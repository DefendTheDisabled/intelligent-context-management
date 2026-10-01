import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
    formatSignedTopologyTokens,
    formatTopologyTokens,
} from "../lib/messages/topology-surface.js"
import { buildQueuedProjectionLines } from "../lib/tools/queue-result.js"
import { stageOperation } from "../lib/state/staged-queue.js"
import { handleInitManagement } from "../lib/commands/init-management.js"
import { createSessionState } from "../lib/state/state.js"
import { createTestSessionState } from "./ordinary-epoch-fixture.js"

/**
 * CP-ctx-062 §12.8 — the one-decimal follow-up to §12.4 item 1, directed by the user on 2026-09-24.
 *
 * CP-062's R04 moved the status figure and the context-status checkpoint distance onto
 * `formatTopologyTokens` (`200.0K`). The other thousands-figures an agent reads beside them kept
 * whole-K rounding (`200K`), so one refusal could show `~200K` next to `100.0K/1000.0K`. This
 * follow-up moves the rest of that set: the four `Planned reduction:` lines, the queue's planned
 * total and projected headroom, and init-management's refusal distance.
 *
 * Each producer case uses a value whose whole-K rendering differs from its N.NK one, so it fails
 * against the old code; the helper table also pins the sub-1K values that render the same either
 * way. Outside §12.4 item 1, and unchanged: the overflow notices, which keep their own whole-K
 * formatter in `overflow-protection.ts`, and the execute result and per-target lines, whose
 * `ui/utils` formatter already shows one decimal but drops a trailing `.0`.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8").replace(/\r\n/g, "\n")
const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1

/** Compaction off, so the boundary is the display ceiling; no hard floor, so no floor note. */
function displayConfig(): any {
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

/** init-management's epoch refusal: a measured 240,000 / 1,000,000 reading, optimize interval 175,000. */
function refusalState(accumulationCounter: number): any {
    const state: any = createSessionState()
    state.agentName = "test-agent"
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    state.contextAwareness.lastTokenCount = 240_000
    state.contextAwareness.lastUsagePct = 24
    state.contextAwareness.lastTokenCountProvenance = "measured"
    state.enrolledContextAwareness = Object.freeze({
        configuredMode: "optimize",
        modeSource: "global",
        thresholds: Object.freeze({ advisory: 0, managementPhase: 90, critical: 94 }),
        accumulationInterval: Object.freeze({ cyclic: 0, optimize: 175_000 }),
    })
    state.resolvedMode = "optimize"
    state.contextAwareness.activated = true
    state.initManagementUsedThisEpoch = true
    state.accumulationCounter = accumulationCounter
    return state
}

/** The queue lines: the ordinary-epoch fixture, which `stageOperation` requires. */
function queueState(): any {
    const state: any = createTestSessionState()
    state.contextAwareness.managementPhaseActive = true
    state.modelContextLimit = 1_000_000
    state.modelInputLimit = 1_000_000
    state.contextAwareness.lastTokenCount = 240_000
    state.managementEntryTokenCount = 0
    state.contextAwareness.lastTokenCountProvenance = "measured"
    return state
}

describe("CP-ctx-062 §12.8 - the remaining agent-facing thousands-figures render N.NK", () => {
    it("formatSignedTopologyTokens keeps a negative's sign, which formatTopologyTokens floors to 0", () => {
        // The premise the helper exists for: the unsigned formatter reports growth as no change.
        assert.equal(formatTopologyTokens(-6_000), "0")
        const cases: Array<[number, string]> = [
            [1_400, "1.4K"],
            [200_000, "200.0K"],
            [999, "999"],
            [0, "0"],
            [-1, "-1"],
            [-512, "-512"],
            [-6_000, "-6.0K"],
            // A magnitude that renders as 0 carries no sign; a non-finite value renders 0, as the
            // shared formatter does.
            [-0.4, "0"],
            [Number.NaN, "0"],
            [Number.NEGATIVE_INFINITY, "0"],
        ]
        for (const [tokens, text] of cases)
            assert.equal(formatSignedTopologyTokens(tokens), text, `${tokens}`)
    })

    it("the queue lines: planned total and projected headroom, through the real producer", () => {
        const lines = (draft: any): string[] => {
            const state = queueState()
            stageOperation(state, draft)
            return buildQueuedProjectionLines(state, displayConfig())
        }
        // 1,400 planned. Whole-K rounding printed `~1K planned.` and `~761K`.
        assert.deepEqual(
            lines({
                tool: "prune",
                callIDs: ["call-prune-a"],
                plannedDelta: 1_400,
                origins: new Map(),
            }),
            [
                "Queue: 1 operation, ~1.4K planned.",
                "Projected after execution: ~24% (~761.4K before model input limit) \u2014 currently ~24%.",
            ],
        )
        // A replacement longer than its original plans growth, and the sign survives. Whole-K
        // rendering printed `~-6000 planned.` and `~754K`.
        assert.deepEqual(
            lines({
                tool: "extract-distill",
                callID: "call-distill",
                replacementText: "a longer replacement",
                originalTokens: 200,
                replacementTokens: 6_200,
                plannedDelta: -6_000,
                origins: new Map(),
            }),
            [
                "Queue: 1 operation, ~-6.0K planned.",
                "Projected after execution: ~25% (~754.0K before model input limit) \u2014 currently ~24%.",
            ],
        )
    })

    it("init-management's refusal distance: one decimal, and under 1K an exact count rather than ~0K", async () => {
        const logger: any = { info() {}, debug() {}, warn() {}, error() {} }
        const firstLine = async (accumulationCounter: number): Promise<string> => {
            const result = await handleInitManagement({
                client: {},
                state: refusalState(accumulationCounter),
                config: displayConfig(),
                logger,
                sessionId: "ses_t_one_decimal",
                messages: [],
            })
            assert.equal(result.success, false)
            return result.message.split("\n")[0]
        }
        const refusal =
            "init-management unavailable: the management opportunity for this interval has been used. " +
            "Next assessment checkpoint after "
        // 98,700 remain. Whole-K rounding printed `~99K`.
        assert.equal(
            await firstLine(76_300),
            `${refusal}~98.7K additional tokens of accumulated work.`,
        )
        // 400 remain. Whole-K rounding printed `~0K`.
        assert.equal(
            await firstLine(174_600),
            `${refusal}~400 additional tokens of accumulated work.`,
        )
    })

    it("source: each Planned reduction line calls the signed formatter", () => {
        // compress's and extract-distill's staging results, and prune's two (tool outputs; blocks).
        const sites: Array<[string, number]> = [
            ["lib/tools/compress.ts", 1],
            ["lib/tools/distill.ts", 1],
            ["lib/tools/prune-shared.ts", 2],
        ]
        for (const [file, expected] of sites) {
            const source = read(file)
            assert.equal(
                count(source, "Planned reduction: ~${formatSignedTopologyTokens("),
                expected,
                file,
            )
            assert.equal(
                count(source, "Planned reduction: ~${"),
                expected,
                `${file}: no other rendering`,
            )
        }
    })
})

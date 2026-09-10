/**
 * CP-ctx-047 §7 item 9 / §9 row 1b — a compound-ref `preserve` must resolve in a COMPRESS-ONLY
 * configuration.
 *
 * THE DEFECT (present at `76ba771`, re-verified at `a6dea08`): `buildManageableIdMap` has exactly
 * one production call site — `inject.ts:872`, inside `buildManageableItemsList`. That builder runs
 * only under `pruneOrDistillEnabled && managementPhaseActive` (`inject.ts:1651,:1658`). But
 * `compress.ts:247` resolves a compound-ref `preserve` through that same `state.manageableIdMap`,
 * and throws at `:250` when the lookup misses. So with prune and extract-distill both disabled,
 * nothing ever builds the map and an ordinary compound-ref `preserve` cannot resolve. The map's
 * lifetime depends on a renderer whose capability gate is NARROWER than the map's own consumers.
 *
 * WHY THE SUITE WAS GREEN: every existing test that exercises a compound-ref `preserve` —
 * `compress-preserve-commit.test.ts:175-177` is the clearest — HAND-POPULATES `manageableIdMap`
 * with a comment reading "the manageable map the injection step would have built for the agent."
 * That is a fixture standing in for the producer, so it asserts against a contract the producer
 * never signed, and it cannot observe a producer that never runs. This file never writes to the
 * map: it drives the real `insertManagementContext` and lets the production path decide.
 *
 * DISCRIMINATION. The two cases differ ONLY in tool permissions and must return OPPOSITE results
 * before the fix and the SAME result after it:
 *   - compress-only  → RED before re-homing, GREEN after   (the defect)
 *   - all-tools      → GREEN before and after              (the confusable control)
 * The all-tools case is what proves the fixture, the ref spelling and the range are sound, so a RED
 * compress-only case indicts the capability gate rather than the test.
 *
 * The FIXTURE GUARD asserts the fixture's own premise — that under all-tools the production path
 * really does mint `msg0001-keep00` — so a malformed fixture fails AS a fixture, not as a defect.
 */
import { describe, it, before, after } from "node:test"
import assert from "node:assert/strict"
import {
    createTestSessionState as createRawSessionState,
    establishTestOrdinaryEpoch,
    TEST_EXACT_READING,
} from "./ordinary-epoch-fixture.js"
import { createCompressTool } from "../lib/tools/compress.js"
import { insertManagementContext } from "../lib/messages/inject.js"
import { assignMessageRefs } from "../lib/message-ids.js"
import { __setPhysicalWriteForTests } from "../lib/state/persistence.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"
import { rm } from "node:fs/promises"
import { tmpdir } from "os"
import { join } from "node:path"

// STORAGE ISOLATION — the physical writer is stubbed; the env is defence in depth.
const TEST_XDG = join(tmpdir(), `icm-cp047-compress-only-${process.pid}-${Date.now()}`)
process.env.XDG_DATA_HOME = TEST_XDG
after(async () => {
    await rm(TEST_XDG, { recursive: true, force: true })
})
before(() => __setPhysicalWriteForTests(async () => {}))
after(() => __setPhysicalWriteForTests(null))

const SES = "ses_cp047_compress_only"

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
}

/**
 * `call_` prefix so `extractFragment` yields the six characters AFTER it — these refs are the exact
 * spelling an agent would type from the CallIDs in its own transcript.
 */
const KEEP = "call_keep00aaaaaa" // → msg0001-keep00 (the preserved output)
const SIB = "call_sib000bbbbbb" // → msg0001-sib000 (its sibling, same message)
const GONE = "call_gone00cccccc" // → msg0002-gone00 (in a removable message)
const KEEP_REF = "msg0001-keep00"

const PROMPT_FIELDS = {
    agent: "build",
    model: { providerID: "anthropic", modelID: "claude-opus-5" },
}

const readPart = (callID: string, output: string, messageID: string): any => ({
    type: "tool",
    id: `p-${callID}`,
    callID,
    tool: "read",
    messageID,
    sessionID: SES,
    state: { status: "completed", input: { filePath: `${callID}.txt` }, output },
})

/**
 * msg0000 u_first   (authored) — range start
 * msg0001 a1                   — holds KEEP (to preserve) and SIB (its sibling)
 * msg0002 a2                   — holds GONE; removable
 * msg0003 a3                   — the authoring message (compress part)
 * msg0004 u_current (authored) — outside the range
 */
function conversation(): any[] {
    return [
        {
            info: {
                id: "u_first",
                sessionID: SES,
                role: "user",
                time: { created: 100 },
                ...PROMPT_FIELDS,
            },
            parts: [
                {
                    type: "text",
                    text: "EARLIER INSTRUCTION ".repeat(40),
                    id: "u_first_p",
                    messageID: "u_first",
                    sessionID: SES,
                },
            ],
        },
        {
            info: { id: "a1", sessionID: SES, role: "assistant", time: { created: 200 } },
            parts: [
                {
                    type: "text",
                    text: "FIRST REPLY ".repeat(40),
                    id: "a1_t",
                    messageID: "a1",
                    sessionID: SES,
                },
                readPart(KEEP, "KEEP THIS OUTPUT ".repeat(40), "a1"),
                readPart(SIB, "SIBLING OUTPUT ".repeat(40), "a1"),
                { type: "step-finish", id: "sf1", messageID: "a1", sessionID: SES },
            ],
        },
        {
            info: { id: "a2", sessionID: SES, role: "assistant", time: { created: 300 } },
            parts: [
                {
                    type: "text",
                    text: "SECOND REPLY ".repeat(40),
                    id: "a2_t",
                    messageID: "a2",
                    sessionID: SES,
                },
                readPart(GONE, "GONE OUTPUT ".repeat(40), "a2"),
                { type: "step-finish", id: "sf2", messageID: "a2", sessionID: SES },
            ],
        },
        {
            info: { id: "a3", sessionID: SES, role: "assistant", time: { created: 400 } },
            parts: [
                {
                    type: "tool",
                    id: "p-cmp",
                    callID: "c-cmp",
                    tool: "compress",
                    messageID: "a3",
                    sessionID: SES,
                    state: { status: "completed", input: {}, output: "" },
                },
                { type: "step-finish", id: "sf3", messageID: "a3", sessionID: SES },
            ],
        },
        {
            info: {
                id: "u_current",
                sessionID: SES,
                role: "user",
                time: { created: 500 },
                ...PROMPT_FIELDS,
            },
            parts: [
                {
                    type: "text",
                    text: "THE LIVE INSTRUCTION ".repeat(40),
                    id: "u_current_p",
                    messageID: "u_current",
                    sessionID: SES,
                },
            ],
        },
    ]
}

/** `deny` is what `resolveManagementCapabilities` reads (`reset-eligibility.ts:83-85`). */
function makeConfig(caps: { prune: boolean; distill: boolean; compress: boolean }): any {
    const config: any = deepCloneConfig(defaultConfig)
    config.contextAwareness.mode = "optimize"
    config.contextAwareness.stepProtection = 0
    config.compactionAuto = false
    config.tools.prune.permission = caps.prune ? "allow" : "deny"
    config.tools.distill.permission = caps.distill ? "allow" : "deny"
    config.tools.compress.permission = caps.compress ? "allow" : "deny"
    return config
}

/**
 * NOTE WHAT THIS DOES NOT DO: it never writes `state.manageableIdMap`. Population is the production
 * path's job and is exactly what is under test. `toolParameters`/`toolIdList` are the tool-cache
 * sync's output, upstream of the map and legitimately scaffolded.
 */
function stateFor(): any {
    const state: any = createRawSessionState()
    state.sessionId = SES // MUST match every message's `sessionID`, or refs resolve `missing-target`
    establishTestOrdinaryEpoch(state, TEST_EXACT_READING)
    state.agentName = "test-agent"
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.managementPhaseShown = true
    state.contextAwareness.lastTokenCount = 200_000
    state.contextAwareness.lastUsagePct = 80
    state.contextAwareness.usableCapacity = 218_000
    state.modelContextLimit = 250_000
    state.modelInputLimit = 0
    state.managementEntryTokenCount = 200_000
    state.resolvedMode = "optimize"
    state.phaseReason = "agent-initiated"
    // FALSE so the production builder actually runs; fixtures that set these true SKIP the build.
    state.managementListInitialized = false
    state.manageableIdMapFrozen = false
    for (const callID of [KEEP, SIB, GONE]) {
        state.toolParameters.set(callID, {
            tool: "read",
            parameters: { filePath: `${callID}.txt` },
            step: 0,
            tokenCount: 500,
        })
        state.toolIdList.push(callID)
    }
    return state
}

function makeClient(messages: any[]): any {
    return {
        session: { messages: async () => ({ data: messages }), prompt: async () => {} },
        tui: { showToast: async () => {} },
    }
}

/**
 * Runs the REAL injection, then the REAL compress tool.
 *
 * The client returns the RAW array while injection runs on a separate copy: ICM's synthetic U1/U2
 * are request-only and never persisted, so a tool fetching session messages must not see them.
 */
async function injectThenPreserve(
    config: any,
): Promise<{ state: any; mapHasKeep: boolean; result: string | Error }> {
    const raw = conversation()
    const presented = conversation()
    const state = stateFor()

    // Mirrors the transform: `hooks.ts:1921` assigns refs BEFORE injection, and
    // `addManageableEntry` mints a compound ref from `state.messageRefs`. Upstream of the map and
    // upstream of what is under test — without it no ref can mint under ANY configuration.
    assignMessageRefs(state, presented as any)

    insertManagementContext(state, config, noopLogger, presented as any)

    const mapHasKeep = state.manageableIdMap.has(KEEP_REF)

    const tool = createCompressTool({
        client: makeClient(raw),
        config,
        workingDirectory: "",
        logger: noopLogger,
        getState: () => state,
    } as any) as any

    try {
        const out = await tool.execute(
            {
                topic: "Range Summary",
                content: {
                    startId: "msg0000",
                    endId: "msg0002",
                    summary: "a short consolidated summary of the range",
                },
                preserve: [KEEP_REF],
            },
            { sessionID: SES as any, messageID: "a3", ask: async () => {} },
        )
        return { state, mapHasKeep, result: out }
    } catch (e: any) {
        return { state, mapHasKeep, result: e as Error }
    }
}

describe("CP-ctx-047 §9 row 1b — compound-ref preserve under compress-only", () => {
    it("FIXTURE GUARD: with prune+distill enabled the production path mints the ref this test uses", async () => {
        const { mapHasKeep, state } = await injectThenPreserve(
            makeConfig({ prune: true, distill: true, compress: true }),
        )
        assert.equal(
            mapHasKeep,
            true,
            `production injection did not mint ${KEEP_REF}; the fixture's premise is wrong, ` +
                `not the product. Map held: [${[...state.manageableIdMap.keys()].join(", ")}]`,
        )
    })

    it("CONTROL (all tools): a compound-ref preserve resolves — green before and after the fix", async () => {
        const { result } = await injectThenPreserve(
            makeConfig({ prune: true, distill: true, compress: true }),
        )
        assert.equal(
            result instanceof Error,
            false,
            `all-tools preserve must resolve, but threw: ${(result as Error)?.message}`,
        )
    })

    it("DEFECT (compress-only): the map is never built, so the same preserve cannot resolve", async () => {
        const { mapHasKeep, result } = await injectThenPreserve(
            makeConfig({ prune: false, distill: false, compress: true }),
        )
        // Both assertions state the SAME defect at two layers: the map is empty, and the tool fails.
        assert.equal(
            mapHasKeep,
            true,
            "compress-only must still build the address map: compress resolves compound-ref " +
                "`preserve` through it, so the map's lifetime must not depend on the prune/distill " +
                "list renderer (CP-ctx-047 §7 item 9).",
        )
        assert.equal(
            result instanceof Error,
            false,
            `compress-only preserve must resolve, but threw: ${(result as Error)?.message}`,
        )
    })
})

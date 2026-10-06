import { describe, it, before, after, mock } from "node:test"
import assert from "node:assert/strict"
import * as fs from "fs/promises"
import { existsSync, promises as mutableFs } from "fs"
import { join } from "path"
import { tmpdir } from "os"
import { syncBuiltinESMExports } from "node:module"
import {
    makePreCutoverOutputSidecar,
    seedCurrentOutputRepresentation,
} from "./output-authority-fixtures.js"

// ================================================================
// CP-ICM-state-persistence (ISSUE-6) — save-cadence + resume fidelity
// ================================================================
// STORAGE_BASE in persistence.ts is computed at module-eval from process.env.XDG_DATA_HOME.
// persistence.ts is pulled in transitively by hooks/state, so we point storage at an isolated
// temp dir and dynamic-import every ICM module in `before` (after the env is set).

const TEST_XDG = join(tmpdir(), `icm-persist-${process.pid}-${Date.now()}`)
const ICM_DIR = join(TEST_XDG, "opencode", "storage", "plugin", "icm")

let saveSessionState: any
let loadSessionState: any
let loadAllSessionStats: any
let snapshotPersistedSessionState: any
let restoreFromPersistence: any
let createSessionState: any
let createLegacySessionState: any
let establishTestOrdinaryEpoch: any
let establishTestAcceptedReading: any
let observeTestReadingRequest: any
let buildOrdinaryCounterEpoch: any
let LEGACY_STATS_EPOCH: string
let LEGACY_STRUCTURE_REVISION: string
let updateContextUsage: any
let applyQueueOnOverflowPreflight: any
let markPersistPending: any
let flushPendingPersistence: any
let applyManagement: any
let resetOnCompaction: any
let insertManagementContext: any
let handleInitManagement: any
let stageOperation: any
let setPhysicalWriteForTests: any
let PERSISTED_VERSION: number
let PersistedStateError: any
let COMPRESSION_OMISSION_AUTHORITY: string
// CP-040 §5.6 — the compaction-retirement lane. Dynamic like everything else here, because
// `state.js` pulls `persistence.js` transitively and STORAGE_BASE is module-eval'd from the env.
let checkSession: any
let asyncRegionKey: any
let asyncRegionTargetFor: any
// CP-ctx-056 R-2 / T-10 — the SURVIVAL surface. `regionGraphFixture`'s revision must not merely
// be well-formed; it must actually survive, or every downstream negative built on it is
// unreachable. See the fixture's own note for why presence is not survival.
let commitSurvives: any
let buildRawMessageIndex: any
let computeOrderedPartIdsFingerprint: any

const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {} }

const cfg = (managementPhase: number): any => ({
    contextAwareness: {
        enabled: true,
        mode: "optimize",
        thresholds: { advisory: 0, managementPhase, critical: 0 },
        accumulationInterval: { cyclic: 0, optimize: 150_000 },
        assessmentStepLimit: 6,
        hardFloor: { enabled: false, retentionPct: 0.5 },
        sunsetSteps: 6,
        modeAutoThreshold: 300_000,
    },
})

// count = input + cache.read + cache.write + output === total
const msgs = (total: number): any[] => [
    {
        info: {
            role: "assistant",
            tokens: {
                input: total - 100,
                output: 100,
                cache: { read: 0, write: 0 },
                reasoning: 0,
            },
        },
        parts: [],
    },
]

function resumeState(anchor: number): any {
    const state = createSessionState()
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    state.resolvedMode = "optimize"
    // Resume conditions: anchor restored, derive flagged, lastTokenCount null (not persisted).
    state.accumulationAnchor = anchor
    state.accumulationNeedsDerive = true
    return state
}

before(async () => {
    process.env.XDG_DATA_HOME = TEST_XDG
    ;({
        saveSessionState,
        loadSessionState,
        loadAllSessionStats,
        snapshotPersistedSessionState,
        markPersistPending,
        flushPendingPersistence,
        PERSISTED_VERSION,
        __setPhysicalWriteForTests: setPhysicalWriteForTests,
    } = await import("../lib/state/persistence.js"))
    const stateModule = await import("../lib/state/state.js")
    restoreFromPersistence = stateModule.restoreFromPersistence
    checkSession = stateModule.checkSession
    ;({ asyncRegionKey, asyncRegionTargetFor } = await import(
        "../lib/messages/async-task-return.js"
    ))
    ;({ buildRawMessageIndex, commitSurvives } = await import(
        "../lib/messages/active-representation.js"
    ))
    ;({ computeOrderedPartIdsFingerprint } = await import("../lib/state/fingerprints.js"))
    const epochFixture = await import("./ordinary-epoch-fixture.js")
    const epochModule = await import("../lib/state/ordinary-counter-epoch.js")
    establishTestOrdinaryEpoch = epochFixture.establishTestOrdinaryEpoch
    establishTestAcceptedReading = epochFixture.establishTestAcceptedReading
    observeTestReadingRequest = epochFixture.observeTestReadingRequest
    buildOrdinaryCounterEpoch = epochModule.buildOrdinaryCounterEpoch
    LEGACY_STATS_EPOCH = epochModule.LEGACY_STATS_EPOCH
    LEGACY_STRUCTURE_REVISION = epochModule.LEGACY_STRUCTURE_REVISION
    createLegacySessionState = () => {
        const state = stateModule.createSessionState()
        state.agentName = "test-agent"
        return state
    }
    createSessionState = () => epochFixture.establishTestOrdinaryEpoch(createLegacySessionState())
    ;({ resetOnCompaction } = await import("../lib/state/utils.js"))
    ;({ updateContextUsage, applyQueueOnOverflowPreflight } = await import("../lib/hooks.js"))
    ;({ stageOperation } = await import("../lib/state/staged-queue.js"))
    ;({ applyManagement } = await import("../lib/messages/index.js"))
    ;({ insertManagementContext } = await import("../lib/messages/inject.js"))
    ;({ handleInitManagement } = await import("../lib/commands/init-management.js"))
    ;({ PersistedStateError } = await import("../lib/state/migration.js"))
    ;({ COMPRESSION_OMISSION_AUTHORITY } = await import(
        "../lib/state/compress-journal.js"
    ))
})

// Full-ish config for the insertManagementContext / handleInitManagement paths
// (mirrors tests/cli-gating.test.ts makeConfig). Fresh object per call.
function makeConfig(): any {
    return {
        contextAwareness: {
            enabled: true,
            mode: "optimize",
            thresholds: { advisory: 0, managementPhase: 90, critical: 94 },
            accumulationInterval: { cyclic: 0, optimize: 150_000 },
            assessmentStepLimit: 6,
            hardFloor: { enabled: true, retentionPct: 0.5 },
            promotion: { enabled: true },
            reset: { enabled: true, cyclicTriggerCount: 4 },
            sunsetSteps: 6,
            stepProtection: 4,
            modeAutoThreshold: 300_000,
            modelModes: {},
            agentModes: {},
            disabledAgents: [],
        },
        tools: {
            settings: { protectedTools: ["task", "write", "edit", "question"] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: ["task"] },
            prune: { permission: "allow" },
        },
        protectedFilePatterns: [],
        protectedUserMessages: true,
        hostPermissions: { agentToolPermissions: new Map() },
    }
}

const cmdCtx = (state: any, config: any, messages: any[] = []): any => ({
    client: {},
    state,
    config,
    logger: noopLogger,
    sessionId: state.sessionId ?? "ses_test",
    messages,
})

after(async () => {
    await fs.rm(TEST_XDG, { recursive: true, force: true })
})

// ================================================================
// DD-1/B5 — accumulationCounter is DERIVED on resume from accumulationAnchor
// ================================================================
describe("accumulation derive (DD-1/B5)", () => {
    it("exact on the no-management path: counter == count - anchor", () => {
        const state = resumeState(100_000)
        updateContextUsage(state, cfg(0), noopLogger, msgs(150_000), new Set<string>(), false)
        assert.equal(state.accumulationCounter, 50_000, "max(0, 150000 - 100000)")
        assert.equal(state.accumulationNeedsDerive, false, "derive flag cleared after first step")
    })

    it("safe-direction clamp when count < anchor (management reduced context): counter == 0, never negative/NaN", () => {
        const state = resumeState(200_000)
        updateContextUsage(state, cfg(0), noopLogger, msgs(180_000), new Set<string>(), false)
        assert.equal(state.accumulationCounter, 0, "max(0, 180000 - 200000) === 0")
        assert.equal(Number.isNaN(state.accumulationCounter), false)
        assert.equal(state.accumulationNeedsDerive, false)
    })

    it("does not derive twice: a second step accumulates normally on top of the derived value", () => {
        const state = resumeState(100_000)
        // Step 1 (resume): derive → 50000, lastTokenCount := 150000.
        updateContextUsage(state, cfg(0), noopLogger, msgs(150_000), new Set<string>(), false)
        assert.equal(state.accumulationCounter, 50_000)
        // Step 2: +delta (160000 - 150000 = 10000) on top of the derived 50000.
        updateContextUsage(state, cfg(0), noopLogger, msgs(160_000), new Set<string>(), false)
        assert.equal(state.accumulationCounter, 60_000, "derived 50000 + delta 10000")
    })
})

// ================================================================
// B5 anchor-absent guard (legacy / never-flushed file) — NO derive, NO NaN
// ================================================================
describe("anchor-absent guard (B5 / legacy)", () => {
    it("restore without an anchor does not flag derive; updateContextUsage seeds the anchor at session-start, no NaN", async () => {
        const s = createSessionState()
        s.sessionId = "anchor-absent"
        s.contextAwareness.activated = true
        s.checkpointEpoch = 3
        // accumulationAnchor stays undefined → JSON.stringify omits the key (a v0-shaped file).
        assert.equal(await saveSessionState(s, noopLogger, []), true)

        const r = createSessionState()
        await restoreFromPersistence(r, "anchor-absent", noopLogger, [])
        assert.equal(r.accumulationAnchor, undefined, "no anchor restored")
        assert.equal(r.accumulationNeedsDerive, false, "derive NOT flagged when anchor absent")
        assert.equal(r.accumulationCounter, 0, "counter stays at the 0 default")
        assert.equal(r.contextAwareness.activated, true, "CM latch still restored")

        // First post-resume step must NOT produce NaN and must seed the anchor (session-start).
        r.modelContextLimit = 1_000_000
        r.contextAwareness.usableCapacity = 1_000_000
        r.resolvedMode = "optimize"
        updateContextUsage(r, cfg(0), noopLogger, msgs(50_000), new Set<string>(), false)
        assert.equal(
            Number.isNaN(r.accumulationCounter),
            false,
            "no max(0, count - undefined) → NaN",
        )
        assert.equal(
            r.accumulationAnchor,
            50_000,
            "session-start seed set the anchor on first valid count",
        )
    })
})

// ================================================================
// A1/B5 — round-trip + S38 invariant (CM restored; PT tuple + lastTokenCount NEVER restored)
// ================================================================
describe("save/restore round-trip + S38 invariant", () => {
    it("restores cumulative-maturity fields but NOT the per-phase tuple or lastTokenCount", async () => {
        const s = createSessionState()
        s.sessionId = "s38"
        // Numeric continuity now needs a saved accepted reading, not merely a bare epoch.
        s.acceptedReadingBinding = { sessionId: s.sessionId,
            reading: { messageId: "s38-reading", timeCreated: 100 }, identity: s.ordinaryReadingIdentity }
        s.contextAwareness.activated = true
        s.contextAwareness.managementCycleCount = 4
        s.checkpointEpoch = 7
        s.resetCount = 2
        s.capacityManagementOccurred = true
        s.accumulationAnchor = 123_456
        s.contextAwareness.usableCapacity = 777_777
        s.modelContextLimit = 1_000_000
        s.modelInputLimit = 900_000
        s.modelLimitsFor = {
            providerId: "provider-a",
            modelId: "model-a",
            apiModelId: null,
        }
        ;(s as any).modelOutputLimit = 64_000
        // PT / load-bearing fields that MUST NOT survive restore (Session-38):
        s.contextAwareness.managementPhaseActive = true
        s.contextAwareness.lastTokenCount = 99_999
        s.contextAwareness.lastTokenCountProvenance = "measured"
        s.stepsSinceManagement = 5
        s.cooldownPending = true
        assert.equal(await saveSessionState(s, noopLogger, []), true)

        const raw = JSON.parse(await fs.readFile(join(ICM_DIR, "s38.json"), "utf-8")).session
        assert.equal(raw.contextAwareness.usableCapacity, 777_777, "usableCapacity persists")
        assert.equal("modelContextLimit" in raw, false)
        assert.equal("modelInputLimit" in raw, false)
        assert.equal("modelLimitsFor" in raw, false)
        assert.equal("modelOutputLimit" in raw, false)
        assert.equal("lastTokenCount" in raw.contextAwareness, false)
        assert.equal("lastTokenCountProvenance" in raw.contextAwareness, false)

        const r = createSessionState()
        const persisted = await restoreFromPersistence(r, "s38", noopLogger, [])
        assert.notEqual(persisted, null)

        // CM restored:
        assert.equal(r.contextAwareness.activated, true)
        assert.equal(r.contextAwareness.managementCycleCount, 4)
        assert.equal(r.checkpointEpoch, 7)
        assert.equal(r.resetCount, 2)
        assert.equal(r.capacityManagementOccurred, true)
        // CP-ctx-068 R2: the save writes the EFFECTIVE anchor, lastTokenCount - accumulationCounter
        // (99,999 - 0), not the raw in-process anchor; lastTokenCount itself is still never saved.
        assert.equal(r.accumulationAnchor, 99_999)
        assert.equal(r.contextAwareness.usableCapacity, 777_777)
        assert.equal(
            r.accumulationNeedsDerive,
            true,
            "anchor present → derive flagged for first step",
        )

        // PT tuple + load-bearing NOT restored (S38):
        assert.equal(
            r.contextAwareness.managementPhaseActive,
            false,
            "managementPhaseActive NOT restored",
        )
        assert.equal(
            r.contextAwareness.lastTokenCount,
            null,
            "lastTokenCount NOT restored (load-bearing)",
        )
        assert.equal(r.contextAwareness.lastTokenCountProvenance, null)
        assert.equal(r.modelContextLimit, undefined)
        assert.equal(r.modelInputLimit, undefined)
        assert.equal(r.modelLimitsFor, null)
        assert.equal("modelOutputLimit" in r, false)
        assert.equal(r.stepsSinceManagement, 0, "stepsSinceManagement NOT persisted")
        assert.equal(r.cooldownPending, false, "cooldownPending NOT persisted")
        assert.equal(
            r.accumulationCounter,
            0,
            "accumulationCounter not restored directly (derived later)",
        )
    })
})

// ================================================================
// B6 — messageRefs is NOT persisted/restored (re-derived by assignMessageRefs)
// ================================================================
describe("messageRefs derive (DD-5/B6)", () => {
    it("does not persist or restore messageRefs", async () => {
        const s = createSessionState()
        s.sessionId = "msgrefs"
        s.contextAwareness.activated = true
        s.messageRefs.byRawId.set("raw-1", "msg0001")
        s.messageRefs.byRef.set("msg0001", "raw-1")
        s.messageRefs.nextRef = 5
        assert.equal(await saveSessionState(s, noopLogger, []), true)

        const raw = JSON.parse(await fs.readFile(join(ICM_DIR, "msgrefs.json"), "utf-8")).session
        assert.equal("messageRefs" in raw, false, "messageRefs not written to disk")

        const r = createSessionState()
        await restoreFromPersistence(r, "msgrefs", noopLogger, [])
        assert.equal(
            r.messageRefs.byRawId.size,
            0,
            "byRawId starts empty (rebuilt by assignMessageRefs)",
        )
        assert.equal(r.messageRefs.byRef.size, 0)
        assert.equal(r.messageRefs.nextRef, 0)
    })
})

// ================================================================
// CP-ICM-management-batch-queue — staged queue is NOT persisted
// ================================================================
describe("staged queue non-persistence", () => {
    it("does not serialize staged fields and restore yields an empty queue by construction", async () => {
        const s = createSessionState()
        s.sessionId = "staged-nonpersist"
        s.contextAwareness.activated = true
        s.stagedOps = [
            {
                seq: 1,
                tool: "prune",
                callIDs: ["call-staged"],
                plannedDelta: 1234,
                origins: new Map([["call-staged", { source: "prune", originMessageId: "u1" }]]),
            },
        ]
        s.stagedPrimaryTargets.add("call-staged")
        s.executeCompletedPendingExit = true
        s.managementActivityGeneration = 7
        s.turnBoundaryExit = true
        s.turnBoundaryGeneration = 7
        s.turnBoundaryVoluntary = true
        s.turnHasUnresolvedManagementRetry = true
        s.lastObservedTerminalAssistantId = "a-observed"
        assert.equal(await saveSessionState(s, noopLogger, []), true)

        const raw = JSON.parse(await fs.readFile(join(ICM_DIR, "staged-nonpersist.json"), "utf-8")).session
        assert.equal("stagedOps" in raw, false, "stagedOps not written to disk")
        assert.equal(
            "stagedPrimaryTargets" in raw,
            false,
            "stagedPrimaryTargets not written to disk",
        )
        assert.equal(
            "executeCompletedPendingExit" in raw,
            false,
            "executeCompletedPendingExit not written to disk",
        )
        for (const field of [
            "managementActivityGeneration",
            "turnBoundaryExit",
            "turnBoundaryGeneration",
            "turnBoundaryVoluntary",
            "turnHasUnresolvedManagementRetry",
            "lastObservedTerminalAssistantId",
        ]) {
            assert.equal(field in raw, false, `${field} not written to disk`)
        }

        const r = createSessionState()
        r.stagedOps = [s.stagedOps[0]]
        r.stagedPrimaryTargets.add("dirty-before-restore")
        r.executeCompletedPendingExit = true
        r.managementActivityGeneration = 8
        r.turnBoundaryExit = true
        r.turnBoundaryGeneration = 8
        r.turnBoundaryVoluntary = true
        r.turnHasUnresolvedManagementRetry = true
        r.lastObservedTerminalAssistantId = "a-dirty"
        await restoreFromPersistence(r, "staged-nonpersist", noopLogger, [])
        assert.equal(r.stagedOps.length, 0, "restore clears process-local staged ops")
        assert.equal(r.stagedPrimaryTargets.size, 0, "restore clears staged target gate")
        assert.equal(r.executeCompletedPendingExit, false, "restore clears execute latch")
        assert.equal(r.managementActivityGeneration, 0)
        assert.equal(r.turnBoundaryExit, false)
        assert.equal(r.turnBoundaryGeneration, null)
        assert.equal(r.turnBoundaryVoluntary, false)
        assert.equal(r.turnHasUnresolvedManagementRetry, false)
        assert.equal(r.lastObservedTerminalAssistantId, null)
    })
})

// ================================================================
// DD-6 — atomic + ordered write
// ================================================================
describe("atomic + ordered write (DD-6)", () => {
    it("produces a valid, parseable file and leaves no .tmp residue", async () => {
        const s = createSessionState()
        s.sessionId = "atomic"
        s.contextAwareness.activated = true
        s.checkpointEpoch = 11
        assert.equal(await saveSessionState(s, noopLogger, []), true)

        const r = createSessionState()
        const persisted = await restoreFromPersistence(r, "atomic", noopLogger, [])
        assert.notEqual(persisted, null, "file parsed (not a torn file → null)")
        assert.equal(r.checkpointEpoch, 11)

        const files = await fs.readdir(ICM_DIR)
        assert.equal(
            files.filter((f) => f.includes(".tmp")).length,
            0,
            "no temp residue after rename",
        )
        assert.equal(files.includes("atomic.json"), true)
    })

    it("per-session queue: of two overlapping saves the NEWER submission wins (no stale rollback)", async () => {
        const s = createSessionState()
        s.sessionId = "ordering"
        s.contextAwareness.activated = true
        // Snapshot is captured synchronously at call time, so p1 captures epoch=1.
        s.checkpointEpoch = 1
        const p1 = saveSessionState(s, noopLogger, [])
        s.checkpointEpoch = 2
        const p2 = saveSessionState(s, noopLogger, [])
        const [r1, r2] = await Promise.all([p1, p2])
        assert.equal(r1, true)
        assert.equal(r2, true)

        const r = createSessionState()
        await restoreFromPersistence(r, "ordering", noopLogger, [])
        assert.equal(r.checkpointEpoch, 2, "newest submission (epoch 2) lands last")
    })
})

// ================================================================
// A1 — coalesced flush cadence (markPersistPending + flushPendingPersistence)
// ================================================================
describe("coalesced flush cadence (A1)", () => {
    it("multiple marks in a step → one flag → one flush that clears the flag and writes state", async () => {
        const s = createSessionState()
        s.sessionId = "flush"
        s.contextAwareness.activated = true
        s.checkpointEpoch = 9
        assert.equal(s.persistPending, false)

        markPersistPending(s, "set-site-a")
        markPersistPending(s, "set-site-b")
        assert.equal(s.persistPending, true, "marks set the dirty flag")

        await flushPendingPersistence(s, noopLogger, [])
        assert.equal(s.persistPending, false, "flag cleared on successful flush")

        const r = createSessionState()
        await restoreFromPersistence(r, "flush", noopLogger, [])
        assert.equal(r.checkpointEpoch, 9, "coalesced flush wrote the state")
    })

    it("is a no-op when persistPending is false (no per-step write — §3.9)", async () => {
        const s = createSessionState()
        s.sessionId = "noflush"
        s.persistPending = false
        await flushPendingPersistence(s, noopLogger, [])
        assert.equal(
            existsSync(join(ICM_DIR, "noflush.json")),
            false,
            "no file written when not pending",
        )
    })
})

// ================================================================
// DD-2/B1 — persist extractDistillReplacements (fixes §1.2 downgrade-on-resume)
// ================================================================
const REMOVED_STUB = "[Output removed — information served its purpose]"

function toolMessages(callID: string): any[] {
    return [
        {
            info: { id: "m1", role: "assistant", time: { created: 100 } },
            parts: [
                {
                    type: "tool",
                    callID,
                    tool: "bash",
                    state: { status: "completed", output: "ORIGINAL FULL OUTPUT" },
                },
            ],
        },
    ]
}

/**
 * CP-040 §5.6 — native compaction retires the async-region graph, and the sidecar records it.
 *
 * THE GAP THESE CLOSE. §5.6 requires compaction to "clear or retire async target/revision state
 * whose raw evidence is no longer available", and §11's traceability row for `resetOnCompaction`
 * carried it as AT-RISK with the remedy already named — "explicit target cleanup + persistence
 * writeback". F-19 had retired the CallID journal on this path for a stated reason that transfers
 * verbatim ("the flat caches were already cleared here, so the journals were the half that
 * outlived the history they describe"), but the SIBLING region stores were never brought into it.
 * `checkSession` then persisted the surviving graph, because its save runs on compaction's own
 * path.
 *
 * SCOPED HONESTLY. This was an INERT gap, and these tests do not claim otherwise: every region
 * consumer re-corroborates against fresh raw before rendering, so no stale body was reachable.
 * What was live is what the second test asserts — the retired graph reached the sidecar,
 * accumulated across compactions, and re-armed reconciliation on every restart.
 */
const REGION_PARENT_MSG = "msg_region00000000000000000000000"
const REGION_PART = "prt_region0000000000000000000000"

// CP-ctx-056 R-2 / T-10 — THE AUTHORING COORDINATES, which are not the target's.
//
// The old fixture conflated the two: it put the CALLBACK's parent/part into `authoredKey` and
// left `commit` as a bare `{kind:"tool-call"}`. Both fields identify the AUTHOR — the
// execute-management tool call that wrote the revision — never the callback being managed. These
// constants exist so the distinction is visible in the fixture rather than only in the validator.
const REGION_AUTHOR_MSG = "msg_regionauthor0000000000000000"
const REGION_AUTHOR_PART = "prt_regionauthor000000000000000"
const REGION_AUTHOR_CALL = "toolu_regionauthor0001"
const REGION_AUTHOR_CREATED = 1_700_000_000_000

/**
 * Raw messages in which `regionGraphFixture`'s commit boundary RESOLVES.
 *
 * Supply this as the raw array wherever the revision must be live. `commitSurvives` looks the
 * boundary's `messageId` up in the raw index and then requires a tool part matching BOTH its
 * `partId` and its `callID` (`active-representation.ts:247-259`), so all three identifiers have
 * to be present together — a message alone is not enough.
 */
function regionAuthoringMessages(): any[] {
    return [
        {
            info: {
                id: REGION_AUTHOR_MSG,
                role: "assistant",
                time: { created: REGION_AUTHOR_CREATED },
            },
            parts: [
                {
                    id: REGION_AUTHOR_PART,
                    type: "tool",
                    tool: "execute-management",
                    callID: REGION_AUTHOR_CALL,
                    state: { status: "completed" },
                },
            ],
        },
    ]
}

/**
 * A graph that satisfies `validateRegionGraphShape`, so it survives a real save/restore.
 *
 * CP-ctx-056 R-2 / T-10 — CORRECTED, and the correction is not cosmetic. The former fixture
 * carried `commit: {kind:"tool-call"}` with no identifiers and a TARGET-shaped `authoredKey`.
 * Both are now refused by the validator, but the deeper problem was that it silently made the
 * revision INERT: `commitSurvives` does `raw.messagesById.get(commit.messageId)` and returns
 * false when the lookup misses, and region materialization selects on `commitSurvives` alone —
 * so a revision built on the old fixture could never be selected as active, and any test whose
 * subject is "what does a surviving region revision do" had no reachable subject at all.
 *
 * PRESENCE IS NOT SURVIVAL. A fixture that merely passes shape validation would satisfy R-2 and
 * still leave that class of negative unreachable — the assertion would read identically before
 * and after the behaviour it is meant to pin. So the commit names real authoring coordinates,
 * `regionAuthoringMessages()` supplies raw in which they resolve, and the premise is asserted
 * directly below rather than assumed.
 */
function regionGraphFixture(): { key: string; evidence: any; revisions: any[] } {
    const target = asyncRegionTargetFor({
        parentMessageId: REGION_PARENT_MSG,
        partId: REGION_PART,
        region: "task_result",
    })
    assert.ok(target, "fixture must mint a region target")
    return {
        key: asyncRegionKey(target),
        evidence: {
            target,
            witness: {
                parentSessionId: "ses_parent0000000000000000000000000",
                parentMessageId: REGION_PARENT_MSG,
                partId: REGION_PART,
                childSessionId: "ses_child00000000000000000000000000",
                sourceTaskCallId: "toolu_regionsource0001",
                canonicalTextSha256: "a".repeat(64),
                pairing: "one-to-one",
                trustBoundary: "cooperative-plugin",
            },
            sourceDescription: "run the analysis",
        },
        revisions: [
            {
                representation: { kind: "prune" },
                // CB-3: the exact authoring tool-call part. All three identifiers are required —
                // `commitSurvives` matches the part by id AND callID, so a boundary missing
                // either cannot be evaluated against raw at all.
                commit: {
                    kind: "tool-call",
                    messageId: REGION_AUTHOR_MSG,
                    partId: REGION_AUTHOR_PART,
                    callId: REGION_AUTHOR_CALL,
                },
                // A real `AuthoredMutationKey` (types.ts): the author's ordinal position, not the
                // target's identity. `remapAuthoredKey` resolves `messageId`/`callId`, and a fork
                // that cannot resolve them DROPS the revision rather than forging a key.
                authoredKey: {
                    messageOrdinal: 0,
                    messageCreatedAt: REGION_AUTHOR_CREATED,
                    messageId: REGION_AUTHOR_MSG,
                    partIndex: 0,
                    partId: REGION_AUTHOR_PART,
                    callId: REGION_AUTHOR_CALL,
                },
            },
        ],
    }
}

describe("CP-ctx-056 T-10 — the region fixture's own premise", () => {
    it("PREMISE: the fixture's revision SURVIVES against its authoring raw", () => {
        const g = regionGraphFixture()
        const commit = g.revisions[0].commit
        // The positive: with the authoring message present, the boundary resolves and the
        // revision is live. Without this, every consumer that needs a surviving revision is
        // asserting against an inert record and cannot tell a fix from a no-op.
        assert.equal(
            commitSurvives(
                commit,
                buildRawMessageIndex(regionAuthoringMessages()),
                computeOrderedPartIdsFingerprint,
            ),
            true,
            "the fixture's commit must resolve in its own authoring raw",
        )
        // NEGATIVE CONTROL — the confusable case, and the exact state the OLD fixture was
        // permanently in. If this returned true the positive above would prove nothing, because
        // survival would not depend on the raw at all.
        assert.equal(
            commitSurvives(commit, buildRawMessageIndex([]), computeOrderedPartIdsFingerprint),
            false,
            "control: with no authoring raw the same commit must NOT survive",
        )
    })

    it("PREMISE: each authoring identifier is load-bearing, not decorative", () => {
        const raw = buildRawMessageIndex(regionAuthoringMessages())
        const base = regionGraphFixture().revisions[0].commit
        // Drop each identifier in turn. A fixture whose survival did not actually depend on all
        // three would keep passing here — which is how the old one read as valid while being
        // inert. This is the discrimination check, not extra coverage.
        for (const field of ["messageId", "partId", "callId"] as const) {
            const mutated = { ...base, [field]: `${base[field]}-wrong` }
            assert.equal(
                commitSurvives(mutated, raw, computeOrderedPartIdsFingerprint),
                false,
                `survival must depend on ${field}`,
            )
        }
    })
})

/** What `findLastCompactionTimestamp` actually looks for (CP-ctx-068 R3 step 1): a COMPLETED
 *  compaction - the user message carrying the `compaction` part, then the finished summary. */
const compactionMarker = (created: number): any[] => [
    { info: { id: "msg_compaction0000", role: "user", time: { created: created - 1 } },
        parts: [{ id: "prt_compaction0000", type: "compaction", auto: false }] },
    { info: { id: "msg_compaction0001", role: "assistant", summary: true, finish: "stop",
        parentID: "msg_compaction0000", time: { created } }, parts: [] },
]

describe("CP-040 §5.6 — compaction retires the async-region graph", () => {
    it("resetOnCompaction clears evidence, journal and the reconciliation flag", () => {
        const s = createSessionState()
        const g = regionGraphFixture()
        s.manage.regionEvidence[g.key] = g.evidence
        s.manage.regionRevisions[g.key] = g.revisions
        s.regionReconciliationPending = true
        // The CallID sibling, populated alongside so its retirement can prove the function
        // actually ran — without it, a `resetOnCompaction` that did nothing at all would still
        // have to be told apart from one that retired the region stores correctly.
        // The current entrance below supplies a complete, graded revision.
        seedCurrentOutputRepresentation(s, { callId: "call-1" })

        // PREMISE: the fixture really populated all three region fields.
        assert.equal(Object.keys(s.manage.regionEvidence).length, 1)
        assert.equal(Object.keys(s.manage.regionRevisions).length, 1)
        assert.equal(s.regionReconciliationPending, true)

        resetOnCompaction(s)

        assert.deepEqual(s.manage.regionEvidence, {}, "target evidence retired")
        assert.deepEqual(s.manage.regionRevisions, {}, "region journal retired")
        assert.equal(s.regionReconciliationPending, false, "reconciliation disarmed")
        // The pre-existing siblings, proving execution rather than a vacuous pass.
        assert.deepEqual(s.outputAuthority.outputs.revisions, {}, "control: the CallID journal still retires")
        assert.deepEqual(s.outputAuthority.records, [], "control: the compression journal also clears")
    })

    it("checkSession persists the RETIRED graph, and a restart does not re-arm over it", async () => {
        const g = regionGraphFixture()

        // CONTROL — with no compaction the graph round-trips intact and DOES re-arm
        // reconciliation. Without this arm, "restored empty" below could not be told apart from
        // region stores that never persist at all, and "pending false" could not be told apart
        // from a flag that is never set.
        const keep = createSessionState()
        keep.sessionId = "region-retire-control"
        keep.contextAwareness.activated = true
        keep.manage.regionEvidence[g.key] = g.evidence
        keep.manage.regionRevisions[g.key] = g.revisions
        assert.equal(await saveSessionState(keep, noopLogger, []), true)

        const kept = createSessionState()
        await restoreFromPersistence(kept, "region-retire-control", noopLogger, [])
        assert.equal(
            Object.keys(kept.manage.regionEvidence).length,
            1,
            "control: the graph does persist and restore",
        )
        assert.equal(
            kept.regionReconciliationPending,
            true,
            "control: a restored graph DOES arm reconciliation",
        )

        // COMPACTED — `checkSession` clears and then saves on the same path, so the sidecar must
        // hold the retirement. This drives `checkSession` rather than composing the two calls by
        // hand, because the ordering is the thing at issue: a save hoisted above the clear would
        // still pass a composition test while persisting the stale graph.
        const s = createSessionState()
        s.sessionId = "region-retire-compacted"
        s.contextAwareness.activated = true
        s.manage.regionEvidence[g.key] = g.evidence
        s.manage.regionRevisions[g.key] = g.revisions
        await checkSession(s, noopLogger, compactionMarker(9_000_000_000_000))

        const back = createSessionState()
        await restoreFromPersistence(back, "region-retire-compacted", noopLogger, compactionMarker(9_000_000_000_000))
        assert.deepEqual(back.manage.regionEvidence, {}, "the sidecar holds retired evidence")
        assert.deepEqual(back.manage.regionRevisions, {}, "the sidecar holds a retired journal")
        assert.equal(
            back.regionReconciliationPending,
            false,
            "and the restart has nothing to reconcile",
        )
    })
})

describe("extractDistillReplacements persistence (DD-2/B1)", () => {
    it("round-trips the callID -> distillation map, paired with manage.toolIds", async () => {
        const s = createSessionState()
        s.sessionId = "ed-roundtrip"
        s.contextAwareness.activated = true
        seedCurrentOutputRepresentation(s, [
            { callId: "call-1", replacement: "DISTILLED ONE" },
            { callId: "call-2", replacement: "DISTILLED TWO" },
        ])
        const messages = toolMessages("call-1")
        messages[0].parts.push(...toolMessages("call-2")[0].parts)
        assert.equal(await saveSessionState(s, noopLogger, messages), true)

        const r = createSessionState()
        await restoreFromPersistence(r, "ed-roundtrip", noopLogger, messages)
        assert.equal(Object.keys(r.outputAuthority.outputs.revisions).length, 2)
        assert.equal(r.outputAuthority.outputs.revisions["call-1"].revisions.at(-1).representation.text, "DISTILLED ONE")
        assert.equal(r.outputAuthority.outputs.revisions["call-2"].revisions.at(-1).representation.text, "DISTILLED TWO")
        // Same-snapshot atomicity (§8): the manage.toolIds it pairs with also restored.
        assert.equal(r.outputAuthority.outputs.revisions["call-1"].revisions.at(-1).representation.kind, "extract-distill")
    })

    it("absent entries → restores to an empty Map (no throw)", async () => {
        const s = createSessionState()
        s.sessionId = "ed-absent"
        s.contextAwareness.activated = true
        assert.equal(await saveSessionState(s, noopLogger, []), true)

        const r = createSessionState()
        await restoreFromPersistence(r, "ed-absent", noopLogger, [])
        assert.deepEqual(r.outputAuthority.outputs.revisions, {})
    })

    it("§1.2 regression: on resume the management transform re-applies the distillation, NOT the stub", () => {
        // Resumed session: manage.toolIds has the distilled item AND extractDistillReplacements
        // (restored via B1) has its distillation text.
        const r = createSessionState()
        r.sessionId = "ed-nodowngrade"
        seedCurrentOutputRepresentation(r, { callId: "call-x", replacement: "CURATED DISTILLATION" })

        const messages = toolMessages("call-x")
        // applyManagement() runs applyExtractDistillReplacements (sets the distillation) BEFORE
        // removeManagedToolOutputs (which skips items present in extractDistillReplacements).
        applyManagement(r, noopLogger, {} as any, messages)

        assert.equal(
            messages[0].parts[0].state.output,
            "CURATED DISTILLATION",
            "distillation survives resume",
        )
        assert.notEqual(messages[0].parts[0].state.output, REMOVED_STUB)
    })

    it("control (non-vacuity): WITHOUT the restored replacement the same item downgrades to the stub", () => {
        // Negative control proving the regression test above is meaningful: with an EMPTY
        // replacements map (the §1.2 bug state) removeManagedToolOutputs overwrites with the stub.
        const r = createSessionState()
        r.sessionId = "ed-control"
        seedCurrentOutputRepresentation(r, { callId: "call-y" })
        // extractDistillReplacements intentionally EMPTY

        const messages = toolMessages("call-y")
        applyManagement(r, noopLogger, {} as any, messages)

        assert.equal(
            messages[0].parts[0].state.output,
            REMOVED_STUB,
            "empty replacements → management stub (the bug B1 fixes)",
        )
    })
})

// ================================================================
// CP-ICM-overflow-protection — withheld metadata persistence (M-3)
// ================================================================
describe("overflow withholding persistence (CP-ICM-overflow-protection M-3)", () => {
    it("round-trips withheld call IDs and notice metadata without raw output", async () => {
        const s = createSessionState()
        s.sessionId = "overflow-roundtrip"
        s.contextAwareness.activated = true
        s.overflowWithheldCallIds.add("call-read")
        s.overflowWithheldOutputs.set("call-read", {
            tool: "read",
            tier: "rerun-safe",
            estimatedTokens: 27_000,
        })
        s.overflowWithheldCallIds.add("call-bash")
        s.overflowWithheldOutputs.set("call-bash", {
            tool: "bash",
            tier: "caution",
            estimatedTokens: 14_500,
        })
        const messages = toolMessages("call-read")
        messages[0].parts.push(...toolMessages("call-bash")[0].parts)
        assert.equal(await saveSessionState(s, noopLogger, messages), true)

        const raw = JSON.parse(await fs.readFile(join(ICM_DIR, "overflow-roundtrip.json"), "utf-8"))
        // Incidental to this test's subject: it pins that a save stamps the CURRENT schema,
        // not which schema that is. Constant-relative so the scheduled v4→v5 (CP-036) and
        // v5→v6 (CP-040) bumps do not surface here as unrelated breakage; the literal value
        // is pinned deliberately in the migration suite, where the version IS the subject.
        assert.equal(raw.persistedVersion, PERSISTED_VERSION)
        assert.deepEqual(raw.session.overflowWithheldCallIds, ["call-read", "call-bash"])
        assert.equal(raw.session.overflowWithheldOutputs["call-read"].tool, "read")
        assert.equal(
            JSON.stringify(raw).includes("ORIGINAL FULL OUTPUT"),
            false,
            "raw tool output is not stored in ICM persistence",
        )

        const r = createSessionState()
        await restoreFromPersistence(r, "overflow-roundtrip", noopLogger, messages)
        assert.equal(r.overflowWithheldCallIds.has("call-read"), true)
        assert.equal(r.overflowWithheldCallIds.has("call-bash"), true)
        assert.deepEqual(r.overflowWithheldOutputs.get("call-read"), {
            tool: "read",
            tier: "rerun-safe",
            estimatedTokens: 27_000,
        })
        assert.deepEqual(r.overflowWithheldOutputs.get("call-bash"), {
            tool: "bash",
            tier: "caution",
            estimatedTokens: 14_500,
        })
    })

    it("older persisted files restore empty overflow state", async () => {
        await writeRawSessionFile("overflow-v1-legacy", {
            ...legacyBase(),
            persistedVersion: 1,
        })

        const r = createSessionState()
        await restoreFromPersistence(r, "overflow-v1-legacy", noopLogger)
        assert.equal(r.overflowWithheldCallIds.size, 0)
        assert.equal(r.overflowWithheldOutputs.size, 0)
    })
})

// ================================================================
// DD-3/B2 — pair-persist the one-shot gates
// ================================================================
async function writeRawSessionFile(sessionId: string, obj: any): Promise<void> {
    await fs.mkdir(ICM_DIR, { recursive: true })
    await fs.writeFile(join(ICM_DIR, `${sessionId}.json`), JSON.stringify(obj), "utf-8")
}

const legacyBase = () => ({
    manage: { toolIds: [], messageIds: [] },
    compressSummaries: [],
    stats: { manageTokenCounter: 0, totalManageTokens: 0 },
    contextAwareness: { activated: true, managementCycleCount: 0 },
    lastUpdated: new Date().toISOString(),
})

const markedAuthorityBase = (manage: Record<string, unknown> = { toolIds: [] }) => ({
    ...legacyBase(),
    persistedVersion: 4,
    compressionOmissionAuthority: COMPRESSION_OMISSION_AUTHORITY,
    manage,
    compressJournal: [],
    legacyCompressedMessageIds: [],
    nextCompressBlockId: 1,
})

describe("CP-ctx-051 §7.5 — omission-authority decode validation", () => {
    it("accepts unmarked input when legacy manage.messageIds ?? [] is a string array", async () => {
        await writeRawSessionFile("authority-unmarked-absent", {
            ...legacyBase(),
            persistedVersion: 4,
            manage: { toolIds: [] },
            compressJournal: [],
            legacyCompressedMessageIds: [],
        })
        await writeRawSessionFile("authority-unmarked-array", {
            ...legacyBase(),
            persistedVersion: 4,
            manage: { toolIds: [], messageIds: ["m1"] },
            compressJournal: [],
            legacyCompressedMessageIds: [],
        })
        await writeRawSessionFile("authority-unmarked-null", {
            ...legacyBase(),
            persistedVersion: 4,
            manage: { toolIds: [], messageIds: null },
            compressJournal: [],
            legacyCompressedMessageIds: [],
        })

        assert.ok(await loadSessionState("authority-unmarked-absent", noopLogger, []))
        assert.ok(await loadSessionState("authority-unmarked-array", noopLogger, []))
        assert.ok(await loadSessionState("authority-unmarked-null", noopLogger, []))
    })

    for (const [label, value] of [
        ["string", "m1"],
        ["mixed-array", ["m1", 2]],
    ] as Array<[string, unknown]>) {
        it(`refuses malformed unmarked flat conversion input (${label})`, async () => {
            await writeRawSessionFile(`authority-unmarked-bad-${label}`, {
                ...legacyBase(),
                persistedVersion: 4,
                manage: { toolIds: [], messageIds: value },
                compressJournal: [],
                legacyCompressedMessageIds: [],
            })
            await assert.rejects(
                () => loadSessionState(`authority-unmarked-bad-${label}`, noopLogger, []),
                (error: any) => error instanceof PersistedStateError,
            )
        })
    }

    it("accepts only the exact marker literal", async () => {
        await writeRawSessionFile("authority-marker-ok", markedAuthorityBase())
        assert.ok(await loadSessionState("authority-marker-ok", noopLogger, []))

        for (const [suffix, marker] of [
            ["foreign", "legacy"],
            ["number", 1],
            ["null", null],
        ]) {
            await writeRawSessionFile(`authority-marker-${suffix}`, {
                ...markedAuthorityBase(),
                compressionOmissionAuthority: marker,
            })
            await assert.rejects(
                () => loadSessionState(`authority-marker-${suffix}`, noopLogger, []),
                (error: any) => error instanceof PersistedStateError,
            )
        }
    })

    it("requires a valid durable floor under journal authority", async () => {
        for (const [suffix, floor, present] of [
            ["missing", undefined, false],
            ["string", "m1", true],
            ["mixed", ["m1", 2], true],
        ] as Array<[string, unknown, boolean]>) {
            const candidate: any = markedAuthorityBase()
            if (present) candidate.legacyCompressedMessageIds = floor
            else delete candidate.legacyCompressedMessageIds
            await writeRawSessionFile(`authority-floor-${suffix}`, candidate)
            await assert.rejects(
                () => loadSessionState(`authority-floor-${suffix}`, noopLogger, []),
                (error: any) => error instanceof PersistedStateError,
            )
        }
    })

    it("tolerates an absent or empty legacy flat member under journal authority", async () => {
        await writeRawSessionFile("authority-flat-absent", markedAuthorityBase())
        await writeRawSessionFile(
            "authority-flat-empty",
            markedAuthorityBase({ toolIds: [], messageIds: [] }),
        )

        assert.ok(await loadSessionState("authority-flat-absent", noopLogger, []))
        assert.ok(await loadSessionState("authority-flat-empty", noopLogger, []))
    })

    it("refuses malformed or nonempty flat input under journal authority, and restore fails closed", async () => {
        await writeRawSessionFile(
            "authority-flat-malformed",
            markedAuthorityBase({ toolIds: [], messageIds: "m1" }),
        )
        await assert.rejects(
            () => loadSessionState("authority-flat-malformed", noopLogger, []),
            (error: any) => error instanceof PersistedStateError,
        )

        await writeRawSessionFile(
            "authority-flat-nonempty",
            markedAuthorityBase({ toolIds: [], messageIds: ["m1"] }),
        )
        const state = createSessionState()
        const restored = await restoreFromPersistence(
            state,
            "authority-flat-nonempty",
            noopLogger,
            [],
        )
        assert.equal(restored, null)
        assert.match(state.persistedStateUnreadable, /nonempty under journal omission authority/)
        assert.equal(Object.hasOwn(state.manage, "messageIds"), false, "no partial authority is installed")
    })

    it("continues to reject a numerically newer version before installation", async () => {
        await writeRawSessionFile("authority-future", {
            ...markedAuthorityBase(),
            persistedVersion: PERSISTED_VERSION + 1,
        })
        await assert.rejects(
            () => loadSessionState("authority-future", noopLogger, []),
            (error: any) => error instanceof PersistedStateError,
        )
    })

    it("emits the marker and no flat member after lane A2 switches writer authority", () => {
        const snapshot = snapshotPersistedSessionState(createSessionState())
        assert.equal(snapshot.outputRepresentationAuthority, "journal")
        assert.equal(Object.hasOwn(snapshot.session.manage, "messageIds"), false, "region metadata cannot carry flat message authority")
        assert.deepEqual(snapshot.graph.legacyCompressedMessageIds, [])
    })

    it("repeats the same conversion after a failed write, then a written marker prevents re-entry", async () => {
        const sessionId = "authority-failed-write-idempotence"
        await writeRawSessionFile(sessionId, {
            ...legacyBase(),
            persistedVersion: 4,
            manage: { toolIds: [], messageIds: ["m-orphan"] },
            compressJournal: [],
            legacyCompressedMessageIds: [],
            nextCompressBlockId: 1,
        })
        const path = join(ICM_DIR, `${sessionId}.json`)
        const original = await fs.readFile(path)
        let publications = 0
        const rename = mutableFs.rename
        const intercepted = mock.method(mutableFs, "rename", async (...args: Parameters<typeof mutableFs.rename>) => {
            publications++
            if (publications === 1) throw new Error("crash before publish")
            return rename(...args)
        })
        syncBuiltinESMExports()
        const first = createSessionState()
        first.sessionId = sessionId
        try {
            await assert.rejects(() => restoreFromPersistence(first, sessionId, noopLogger, []))
            assert.deepEqual(first.outputAuthority.legacyCompressedMessageIds, [], "failed publication installs no converted authority")
            assert.equal(publications, 1)
            assert.equal(first.persistFailedOutstanding, true)
            assert.ok(first.persistedStateUnreadable)
            assert.deepEqual(await fs.readFile(path), original, "failure preserves the ORIGINAL unmarked bytes")
            const second = createSessionState()
            second.sessionId = sessionId
            assert.ok(await restoreFromPersistence(second, sessionId, noopLogger, []))
            assert.deepEqual(second.outputAuthority.legacyCompressedMessageIds, ["m-orphan"])
            assert.equal(publications, 2, "untouched old bytes repeat the conversion/publication")
            assert.equal(second.persistedStateUnreadable, null)
            const written = JSON.parse(await fs.readFile(path, "utf8"))
            assert.equal(written.outputRepresentationAuthority, "journal")
            assert.equal("messageIds" in written.session.manage, false)
            const third = await loadSessionState(sessionId, noopLogger, [])
            assert.deepEqual(third.graph.legacyCompressedMessageIds, ["m-orphan"])
            assert.equal(publications, 2, "a written current marker never re-enters migration publication")
        } finally {
            intercepted.mock.restore()
            syncBuiltinESMExports()
        }
    })
})

describe("CP-ctx-051 §7.2/§7.4 — pre-v4 flat handoff", () => {
    it("keeps legacy bytes outside live Manage, snapshots them while pending, and retires both on compaction", async () => {
        await writeRawSessionFile("authority-pre-v4-handoff", {
            ...legacyBase(),
            persistedVersion: 3,
            manage: { toolIds: [], messageIds: ["m-old"] },
        })
        const state = createSessionState()
        assert.ok(await restoreFromPersistence(state, "authority-pre-v4-handoff", noopLogger, []))

        assert.equal(Object.hasOwn(state, "legacyPersistedMigrationPending"), false)
        assert.equal(Object.hasOwn(state, "pendingLegacyManageMessageIds"), false)
        assert.equal(Object.hasOwn(state.manage, "messageIds"), false, "migration input is not live authority")
        const pendingSnapshot = snapshotPersistedSessionState(state)
        assert.equal(
            pendingSnapshot.outputRepresentationAuthority,
            "journal",
            "only fully converted state can be installed",
        )
        assert.deepEqual(
            pendingSnapshot.graph.legacyCompressedMessageIds,
            ["m-old"],
            "a save before raw reconciliation preserves the conversion input",
        )

        resetOnCompaction(state, noopLogger)
        assert.equal(Object.hasOwn(state, "legacyPersistedMigrationPending"), false)
        assert.equal(Object.hasOwn(state, "pendingLegacyManageMessageIds"), false)
        const retiredSnapshot = snapshotPersistedSessionState(state)
        assert.equal("messageIds" in retiredSnapshot.session.manage, false)
        assert.equal(retiredSnapshot.outputRepresentationAuthority, "journal")
        assert.deepEqual(retiredSnapshot.graph.legacyCompressedMessageIds, [], "compaction retires the migrated floor")
    })
})

describe("paired one-shot gates (DD-3/B2)", () => {
    it("restores both gates when their partner latches are present", async () => {
        const s = createSessionState()
        s.sessionId = "gates-full"
        s.contextAwareness.activated = true
        s.checkpointEpoch = 4 // partner of initManagementUsedThisEpoch
        s.initManagementUsedThisEpoch = true
        s.capacityManagementOccurred = true // partner of resetNoticeShown
        s.resetNoticeShown = true
        assert.equal(await saveSessionState(s, noopLogger, []), true)

        const r = createSessionState()
        await restoreFromPersistence(r, "gates-full", noopLogger, [])
        assert.equal(
            r.initManagementUsedThisEpoch,
            true,
            "epoch gate restored (checkpointEpoch present)",
        )
        assert.equal(
            r.resetNoticeShown,
            true,
            "reset gate restored (capacityManagementOccurred present)",
        )
    })

    it("legacy file without the gate fields → both default to false (no re-trigger)", async () => {
        await writeRawSessionFile("gates-legacy", {
            ...legacyBase(),
            checkpointEpoch: 3,
            capacityManagementOccurred: true,
            // initManagementUsedThisEpoch / resetNoticeShown ABSENT
        })
        const r = createSessionState()
        assert.ok(await restoreFromPersistence(r, "gates-legacy", noopLogger, []))
        assert.equal(r.initManagementUsedThisEpoch, false, "absent gate defaults false")
        assert.equal(r.resetNoticeShown, false, "absent gate defaults false")
        assert.equal(r.checkpointEpoch, 3, "partner still restored")
    })

    it("does not restore a gate whose partner latch is absent (paired guard)", async () => {
        await writeRawSessionFile("gates-orphan", {
            ...legacyBase(),
            // partners (checkpointEpoch / capacityManagementOccurred) ABSENT, gates present
            initManagementUsedThisEpoch: true,
            resetNoticeShown: true,
        })
        const r = createSessionState()
        assert.ok(await restoreFromPersistence(r, "gates-orphan", noopLogger, []))
        assert.equal(
            r.initManagementUsedThisEpoch,
            false,
            "epoch gate NOT restored without checkpointEpoch",
        )
        assert.equal(
            r.resetNoticeShown,
            false,
            "reset gate NOT restored without capacityManagementOccurred",
        )
    })
})

// ================================================================
// DD-4/B3 — persistedVersion + v0→v1 migration
// ================================================================
describe("persistedVersion + v0→v1 migration (DD-4/B3)", () => {
    it("loads a legacy v0 file with no crash/NaN, ignores unread legacy keys, defaults new fields", async () => {
        await writeRawSessionFile("v0-file", {
            ...makePreCutoverOutputSidecar({ toolIds: ["t1"], messageIds: [] }),
            compressSummaries: [],
            stats: { manageTokenCounter: 0, totalManageTokens: 5 },
            contextAwareness: { activated: true, managementCycleCount: 2 },
            // Legacy keys the CP stopped reading:
            messageRefs: { byRawId: { raw1: "msg0001" }, byRef: { msg0001: "raw1" }, nextRef: 2 },
            accumulationCounter: 80_000,
            // v1/v2-only fields ABSENT: accumulationAnchor, persistedVersion, the gates,
            // overflow metadata
            checkpointEpoch: 5,
            resetCount: 1,
            capacityManagementOccurred: true,
            lastUpdated: new Date().toISOString(),
        })

        const r = createSessionState()
        const persisted = await restoreFromPersistence(r, "v0-file", noopLogger, toolMessages("t1"))
        assert.notEqual(persisted, null, "v0 file loads")
        // CM restored:
        assert.equal(r.contextAwareness.activated, true)
        assert.equal(r.checkpointEpoch, 5)
        assert.equal(r.resetCount, 1)
        // CP-036 §8.1 — a pre-repair value is DELIBERATELY NOT restored. This v0 file carries
        // `capacityManagementOccurred: true`, but under the old semantics that flag was set at
        // phase EXIT and could be set by a capacity phase that managed nothing (R-3/R-15).
        // Honouring it would let a broken record become repaired authority across a restart, so
        // the field initializes false below the repaired-semantics version. `resetCount` above
        // still restores, as a mixed non-authorizing diagnostic.
        assert.equal(
            r.capacityManagementOccurred,
            false,
            "pre-repair evidence must not become repaired authority",
        )
        assert.equal(r.outputAuthority.outputs.revisions.t1.revisions[0].representation.kind, "prune")
        // Legacy keys ignored:
        assert.equal(r.accumulationAnchor, undefined, "no anchor in v0 → undefined")
        assert.equal(r.accumulationNeedsDerive, false, "derive NOT flagged (anchor absent)")
        assert.equal(r.accumulationCounter, 0, "legacy accumulationCounter ignored")
        assert.equal(
            r.messageRefs.byRawId.size,
            0,
            "legacy messageRefs ignored (rebuilt by assignMessageRefs)",
        )
        // New gates default false:
        assert.equal(r.initManagementUsedThisEpoch, false)
        assert.equal(r.resetNoticeShown, false)

        // First post-resume step: no NaN, session-start seeds the anchor.
        r.modelContextLimit = 1_000_000
        r.contextAwareness.usableCapacity = 1_000_000
        r.resolvedMode = "optimize"
        updateContextUsage(r, cfg(0), noopLogger, msgs(40_000), new Set<string>(), false)
        assert.equal(Number.isNaN(r.accumulationCounter), false, "no NaN from a v0 file")
        assert.equal(r.accumulationAnchor, 40_000, "session-start seeded the anchor")
    })

    it("forward-migrates: re-saving a loaded v0 file rewrites it in v1 shape", async () => {
        await writeRawSessionFile("v0-migrate", {
            manage: { toolIds: [], messageIds: [] },
            compressSummaries: [],
            stats: { manageTokenCounter: 0, totalManageTokens: 0 },
            contextAwareness: { activated: true, managementCycleCount: 0 },
            messageRefs: { byRawId: {}, byRef: {}, nextRef: 0 },
            accumulationCounter: 12_345,
            checkpointEpoch: 1,
            lastUpdated: new Date().toISOString(),
        })

        const r = createSessionState()
        assert.ok(await restoreFromPersistence(r, "v0-migrate", noopLogger, []))
        // restoreFromPersistence does not set sessionId (the caller owns it, as in
        // ensureSessionInitialized / the compaction-restart hook) — mirror that here.
        r.sessionId = "v0-migrate"
        r.accumulationAnchor = 7_000 // as if the session-start step seeded it
        assert.equal(await saveSessionState(r, noopLogger, []), true)

        const raw = JSON.parse(await fs.readFile(join(ICM_DIR, "v0-migrate.json"), "utf-8"))
        assert.equal(raw.persistedVersion, PERSISTED_VERSION, "atomic migration stamps the complete current envelope")
        assert.equal("accumulationCounter" in raw.session, false, "legacy accumulationCounter dropped")
        assert.equal("messageRefs" in raw.session, false, "legacy messageRefs dropped")
        assert.equal(raw.session.accumulationAnchor, 7_000, "anchor written")
        assert.deepEqual(raw.session.overflowWithheldCallIds, [], "overflow call IDs initialized empty")
        assert.deepEqual(raw.session.overflowWithheldOutputs, {}, "overflow metadata initialized empty")
    })
})

// ================================================================
// F1 (audit MUST) — flush-flag race: a mark during an in-flight flush must not be lost
// ================================================================
describe("flush-flag race (F1)", () => {
    it("a persisted-field mutation made while a prior flush is in flight survives", async () => {
        const s = createSessionState()
        s.sessionId = "flush-race"
        s.contextAwareness.activated = true
        s.checkpointEpoch = 1
        markPersistPending(s, "step-N")

        // Start flush A WITHOUT awaiting. flushPendingPersistence + saveSessionState run
        // synchronously up to saveSessionState's internal `await thisWrite`, so by the time
        // control returns here the snapshot (epoch=1) is captured and — with the optimistic
        // clear — persistPending has already been cleared.
        const flushA = flushPendingPersistence(s, noopLogger, [])

        // Step N+1 lifecycle event mutates a persisted field and re-marks WHILE flush A is
        // still in flight (its queued write has not resolved yet).
        s.checkpointEpoch = 2
        markPersistPending(s, "step-N+1")

        await flushA

        // Mechanism: the N+1 mark must survive flush A's completion. Clear-on-success clears it
        // here (flag was true throughout, so flush A's success clears the mark step N+1 set) -> RED.
        // Optimistic-clear cleared BEFORE the snapshot await, so the N+1 mark sets it true and
        // flush A's success is a no-op -> GREEN.
        assert.equal(s.persistPending, true, "later mark survives an in-flight flush")

        // Consequence: a follow-up flush persists the NEWER value. (Under clear-on-success the
        // flag is false here, so the follow-up no-ops and disk stays epoch=1.)
        await flushPendingPersistence(s, noopLogger, [])
        const r = createSessionState()
        await restoreFromPersistence(r, "flush-race", noopLogger, [])
        assert.equal(r.checkpointEpoch, 2, "newer lifecycle mutation reaches disk")
    })
})

// ================================================================
// CP-ICM-sticky-baseline-accounting — post-management baseline persistence (T7 partial)
// ================================================================
describe("post-management baseline persistence (CP-ICM-sticky-baseline-accounting)", () => {
    it("round-trips an active baseline; seeds last%; flags MED-2; does NOT restore managementPhaseActive", async () => {
        // This historical pre-binding HOLD has no epoch, not an uncorroborated v3 amount.
        const s = createLegacySessionState()
        assert.equal(s.ordinaryCounterEpoch, null)
        assert.equal(s.acceptedReadingBinding, null)
        s.sessionId = "pmb-roundtrip"
        s.contextAwareness.activated = true
        s.contextAwareness.managementPhaseActive = true // must NOT be restored from the baseline
        s.contextAwareness.postManagementBaseline = {
            active: true,
            baselineCount: 771_000,
            baselineUsagePct: 77,
            anchorMessageId: "A2",
            anchorCreatedAt: 12_345,
            overflowReasoningCarry: 18_500,
        }
        assert.equal(await saveSessionState(s, noopLogger, []), true)

        const r = createSessionState()
        await restoreFromPersistence(r, "pmb-roundtrip", noopLogger, [])
        const b = r.contextAwareness.postManagementBaseline
        assert.ok(b, "baseline rehydrated")
        assert.equal(b.active, true)
        assert.equal(b.baselineCount, 771_000)
        assert.equal(b.baselineUsagePct, 77)
        assert.equal(b.anchorMessageId, "A2")
        assert.equal(b.anchorCreatedAt, 12_345)
        // C10 (CP-ICM-reasoning-token-overflow-accounting §2.3): the carry round-trips on the
        // baseline AND seeds the live carry, rehydrating the normal regime after resume.
        assert.equal(b.overflowReasoningCarry, 18_500, "carry round-trips on the baseline")
        assert.equal(
            r.contextAwareness.overflowReasoningCarry,
            18_500,
            "live carry seeded from the restored baseline",
        )
        // provisional seed so a resume mid-hold doesn't momentarily expose a stale scan
        assert.equal(r.contextAwareness.lastTokenCount, 771_000)
        assert.equal(r.contextAwareness.lastUsagePct, 77)
        assert.equal(r.contextAwareness.lastTokenCountProvenance, "derived")
        // MED-2: anchor-presence validation deferred to the first transform
        assert.equal(r.postManagementBaselineNeedsValidation, true)
        // §2.6: managementPhaseActive is NOT restored (accounting continuity, not phase license)
        assert.equal(r.contextAwareness.managementPhaseActive, false)
    })

    it("absent baseline → restores to null, no validation flag (presence-guarded)", async () => {
        const s = createSessionState()
        s.sessionId = "pmb-absent"
        s.contextAwareness.activated = true
        assert.equal(await saveSessionState(s, noopLogger, []), true)

        const r = createSessionState()
        await restoreFromPersistence(r, "pmb-absent", noopLogger, [])
        assert.equal(r.contextAwareness.postManagementBaseline, null)
        assert.equal(r.postManagementBaselineNeedsValidation, false)
    })

    // C10 negative half (CP-ICM-reasoning-token-overflow-accounting §2.3): a PRE-CP (v2) active
    // baseline carries no overflowReasoningCarry, so R_prev is unrecoverable. Seeding 0 would drop
    // R_prev (5-30K) → first held request under-projects → crash. FAIL-SAFE: discard the baseline,
    // clear the paired carry, flag one-shot validation. Do NOT seed lastTokenCount from it.
    it("legacy baseline WITHOUT overflowReasoningCarry → FAIL-SAFE discarded (carry not defaulted)", async () => {
        await writeRawSessionFile("pmb-legacy-nocarry", {
            manage: { toolIds: [], messageIds: [] },
            compressSummaries: [],
            stats: { manageTokenCounter: 0, totalManageTokens: 0 },
            contextAwareness: {
                activated: true,
                managementCycleCount: 0,
                postManagementBaseline: {
                    active: true,
                    baselineCount: 771_000,
                    baselineUsagePct: 77,
                    anchorMessageId: "A2",
                    anchorCreatedAt: 12_345,
                    // NO overflowReasoningCarry — the legacy v2 shape
                },
            },
            persistedVersion: 2,
            lastUpdated: new Date().toISOString(),
        })

        const r = createSessionState()
        assert.ok(await restoreFromPersistence(r, "pmb-legacy-nocarry", noopLogger, []))
        assert.equal(
            r.contextAwareness.postManagementBaseline,
            null,
            "legacy baseline without the field is discarded, not rehydrated",
        )
        assert.equal(
            r.contextAwareness.overflowReasoningCarry,
            0,
            "paired carry cleared to 0 (NOT a defaulted live carry that drops R_prev)",
        )
        assert.equal(
            r.postManagementBaselineNeedsValidation,
            true,
            "uniform one-shot handling flag set",
        )
        assert.equal(
            r.contextAwareness.lastTokenCount,
            null,
            "the discarded baseline is NOT seeded into lastTokenCount — next clean scan reads raw (safe)",
        )
    })
})

// ================================================================
// CP-ICM-sticky-baseline-accounting — atomicity (HIGH-1) + resume-mid-hold (HIGH-2)
// ================================================================
describe("post-management baseline atomicity + resume-mid-hold (HIGH-1 / HIGH-2)", () => {
    // T14 — the relocated direct save captures the management decision AND the baseline together.
    it("T14 atomicity: the direct save snapshots BOTH the prune decision and the baseline", async () => {
        // Preserve the original pre-binding history; bound v1/v3 transfer is covered separately.
        const s = createLegacySessionState()
        assert.equal(s.ordinaryCounterEpoch, null)
        assert.equal(s.acceptedReadingBinding, null)
        s.sessionId = "pmb-atomic"
        s.contextAwareness.activated = true
        // A management op: the prune decision...
        seedCurrentOutputRepresentation(s, { callId: "call-pruned" })
        // ...and the baseline armed in the SAME state, before the next transform's coalesced flush.
        s.contextAwareness.postManagementBaseline = {
            active: true,
            baselineCount: 771_000,
            baselineUsagePct: 77,
            anchorMessageId: "A2",
            anchorCreatedAt: 5_000,
            overflowReasoningCarry: 0,
        }
        // The tool's relocated direct save (now AFTER arming) — one snapshot of both.
        assert.equal(await saveSessionState(s, noopLogger, toolMessages("call-pruned")), true)

        const r = createSessionState()
        await restoreFromPersistence(r, "pmb-atomic", noopLogger, toolMessages("call-pruned"))
        assert.equal(r.outputAuthority.outputs.revisions["call-pruned"].revisions.at(-1).representation.kind, "prune", "prune decision restored")
        assert.ok(
            r.contextAwareness.postManagementBaseline?.active,
            "baseline restored (atomic with it)",
        )
        assert.equal(r.contextAwareness.postManagementBaseline!.anchorMessageId, "A2")
        // First post-restart transform will validate/reject the stale anchor (MED-2 flag set).
        assert.equal(r.postManagementBaselineNeedsValidation, true)
    })

    // T15 — accumulationNeedsDerive stays pending through held steps; derives on the first clean step.
    it("T15 resume-mid-hold: derive defers through held steps, then derives from the CLEAN count", () => {
        const mkAsst = (id: string, created: number, total: number): any[] => [
            {
                info: {
                    id,
                    role: "assistant",
                    time: { created },
                    tokens: {
                        input: total - 100,
                        output: 100,
                        cache: { read: 0, write: 0 },
                        reasoning: 0,
                    },
                },
                parts: [],
            },
        ]
        const userPost: any = {
            info: { id: "U1", role: "user", time: { created: 2_000 } },
            parts: [{ type: "text", text: "post-anchor content accrued during the blind window" }],
        }

        const state = createSessionState()
        state.modelContextLimit = 1_000_000
        state.contextAwareness.usableCapacity = 1_000_000
        state.resolvedMode = "optimize"
        // Resume conditions: anchor restored, derive flagged; baseline rehydrated + held; lastTokenCount seeded.
        // CP-ctx-068 R2: the saved anchor is the EFFECTIVE one, in the held count's units - this
        // session saved at 770K with 50K accumulated, so its anchor is 720K.
        state.accumulationAnchor = 720_000
        state.accumulationNeedsDerive = true
        state.contextAwareness.lastTokenCount = 770_000
        state.contextAwareness.postManagementBaseline = {
            active: true,
            baselineCount: 770_000,
            baselineUsagePct: 77,
            anchorMessageId: "A2",
            anchorCreatedAt: 1_000,
        }

        // Held step 1 (scan resurfaces the stale anchor; post-anchor growth accrues) → CP-ctx-068
        // R2: this is the first ordinary counted step, so the rebuild runs HERE, against the held
        // count, and the post-anchor growth the running process would count is kept (C-M1).
        updateContextUsage(
            state,
            cfg(0),
            noopLogger,
            [...mkAsst("A2", 1_000, 925_000), userPost],
            new Set<string>(),
            false,
        )
        assert.equal(state.accumulationNeedsDerive, false, "rebuilt at the first (held) counted step")
        const held = state.contextAwareness.lastTokenCount!
        assert.ok(held > 770_000, "PREMISE: the held step carries post-anchor growth")
        assert.equal(state.accumulationCounter, held - 720_000, "saved 50K plus the held step's growth")
        // Held step 2 → no further change; the counter stands.
        updateContextUsage(
            state,
            cfg(0),
            noopLogger,
            [...mkAsst("A2", 1_000, 925_000), userPost],
            new Set<string>(),
            false,
        )
        assert.equal(state.accumulationCounter, held - 720_000, "a repeated held step adds nothing")

        // First CLEAN step (a genuine post-anchor reading releases, LOWER than the held count): the
        // fall is not counted, exactly as in the running process; the pre-release growth survives.
        updateContextUsage(
            state,
            cfg(0),
            noopLogger,
            [...mkAsst("B1", 3_000, 200_000), userPost],
            new Set<string>(),
            false,
        )
        assert.equal(state.accumulationNeedsDerive, false)
        assert.equal(
            state.accumulationCounter,
            held - 720_000,
            "the release's fall is not counted; nothing is re-derived from the clean count",
        )
    })

    // Fix 1 — resume-mid-hold RELEASE where the genuine reading is HIGHER than the held estimate.
    // The restore-seed of lastTokenCount makes previousTokenCount non-null on the derive step, so
    // the positive-delta block would re-add (count - heldEstimate) ON TOP of the derive's
    // (count - anchor) → double-count. The derivedThisStep guard must skip the delta this step.
    // (T15 only covered a LOWER release, where the negative delta was skipped anyway — masking this.)
    it("resume-mid-hold HIGHER release: derive only, no derive+delta double-count (Fix 1)", () => {
        const mkAsst = (id: string, created: number, total: number): any[] => [
            {
                info: {
                    id,
                    role: "assistant",
                    time: { created },
                    tokens: {
                        input: total - 100,
                        output: 100,
                        cache: { read: 0, write: 0 },
                        reasoning: 0,
                    },
                },
                parts: [],
            },
        ]

        const resumed = () => {
            const state = createSessionState()
            state.modelContextLimit = 1_000_000
            state.contextAwareness.usableCapacity = 1_000_000
            state.resolvedMode = "optimize"
            state.accumulationAnchor = 50_000
            state.accumulationNeedsDerive = true
            state.contextAwareness.lastTokenCount = 60_000 // seeded by baseline restore (the seed at issue)
            state.contextAwareness.postManagementBaseline = {
                active: true,
                baselineCount: 60_000,
                baselineUsagePct: 6,
                anchorMessageId: "A2",
                anchorCreatedAt: 1_000,
            }
            return state
        }

        // The release IS the first counted step: a genuine post-anchor reading of 90K (HIGHER than
        // the 60K held estimate). rebuild = 90K - 50K anchor = 40K; the delta block must be SKIPPED
        // this step (without the fix it would be 70K).
        const direct = resumed()
        updateContextUsage(direct, cfg(0), noopLogger, mkAsst("B1", 2_000, 90_000), new Set<string>(), false)
        assert.equal(direct.accumulationNeedsDerive, false, "rebuilt on the release step")
        assert.equal(direct.accumulationCounter, 40_000, "counter === count - anchor (no double-count)")

        // CP-ctx-068 R2: a held step first is now the rebuild step (60K - 50K = 10K, its own delta
        // skipped), and the release then counts only its rise (+30K) - the same 40K, reached as the
        // running process would reach it.
        const viaHold = resumed()
        updateContextUsage(viaHold, cfg(0), noopLogger, mkAsst("A2", 1_000, 925_000), new Set<string>(), false)
        assert.equal(viaHold.accumulationNeedsDerive, false, "rebuilt at the held step")
        assert.equal(viaHold.accumulationCounter, 10_000)
        updateContextUsage(viaHold, cfg(0), noopLogger, mkAsst("B1", 2_000, 90_000), new Set<string>(), false)
        assert.equal(viaHold.accumulationCounter, 40_000, "the release counts only its rise")
    })
})

// ================================================================
// F3 (audit S2) — deferred re-anchor (accumulationAnchorNeedsReset → next-step capture)
// ================================================================
describe("deferred re-anchor (DD-1/B5)", () => {
    it("compaction sets the flag; the next non-writeback step captures the post-compaction anchor", () => {
        const state = createSessionState()
        state.modelContextLimit = 1_000_000
        state.contextAwareness.usableCapacity = 1_000_000
        state.resolvedMode = "optimize"
        state.accumulationAnchor = 40_000
        state.contextAwareness.lastTokenCount = 300_000 // pre-compaction high
        state.contextAwareness.lastTokenCountProvenance = "derived"

        resetOnCompaction(state)
        assert.equal(state.accumulationAnchorNeedsReset, true, "compaction flags a re-anchor")
        assert.equal(state.accumulationCounter, 0, "compaction zeroed the counter")
        assert.equal(state.contextAwareness.lastTokenCount, 300_000, "compaction retains count")
        assert.equal(
            state.contextAwareness.lastTokenCountProvenance,
            "derived",
            "compaction retains paired provenance",
        )

        // Next step: realistic post-compaction LOW count → negative delta, no spurious accumulation.
        updateContextUsage(state, cfg(0), noopLogger, msgs(60_000), new Set<string>(), false)
        assert.equal(state.contextAwareness.lastTokenCountProvenance, "measured")
        assert.equal(state.accumulationAnchor, 60_000, "re-anchored at the post-compaction count")
        assert.equal(state.accumulationAnchorNeedsReset, false, "flag cleared")
        assert.equal(state.accumulationCounter, 0, "no spurious accumulation (count dropped)")
        assert.equal(state.persistPending, true, "re-anchor armed the flush")

        // Subsequent growth is measured from the new anchor/baseline.
        updateContextUsage(state, cfg(0), noopLogger, msgs(90_000), new Set<string>(), false)
        assert.equal(state.accumulationCounter, 30_000, "delta 90000-60000 from the new baseline")
    })

    it("defers the capture on a HELD baseline step, captures on the next clean step (§8 clean count)", () => {
        const state = createSessionState()
        state.modelContextLimit = 1_000_000
        state.contextAwareness.usableCapacity = 1_000_000
        state.resolvedMode = "optimize"
        state.accumulationAnchorNeedsReset = true
        // Held baseline step: the scan resurfaces the anchor → HOLD (ranCleanTotal false), so
        // `count` is the estimate (NOT a clean API total). The capture must DEFER rather than
        // anchor on the estimate (HIGH-2). Replaces the retired lastStepHadManagementTool guard.
        state.contextAwareness.postManagementBaseline = {
            active: true,
            baselineCount: 90_000,
            baselineUsagePct: 9,
            anchorMessageId: "A2",
            anchorCreatedAt: 5_000,
        }
        state.contextAwareness.lastTokenCount = 90_000
        const heldMsgs: any[] = [
            {
                info: {
                    id: "A2",
                    role: "assistant",
                    time: { created: 5_000 },
                    tokens: {
                        input: 499_900,
                        output: 100,
                        cache: { read: 0, write: 0 },
                        reasoning: 0,
                    },
                },
                parts: [],
            },
        ]
        updateContextUsage(state, cfg(0), noopLogger, heldMsgs, new Set<string>(), false)
        assert.equal(
            state.accumulationAnchorNeedsReset,
            true,
            "capture deferred on a held baseline step",
        )
        assert.equal(state.accumulationAnchor, undefined, "no anchor from a held estimate")

        // Next clean step (baseline cleared) captures the clean count.
        state.contextAwareness.postManagementBaseline = null
        updateContextUsage(state, cfg(0), noopLogger, msgs(200_000), new Set<string>(), false)
        assert.equal(state.accumulationAnchorNeedsReset, false, "flag cleared on a clean step")
        assert.equal(state.accumulationAnchor, 200_000, "anchor captured = clean count")
    })

    it("reset (inject path) flags the same deferred re-anchor (uniform with compaction)", () => {
        const state = createSessionState()
        state.sessionId = "reset-reanchor"
        state.contextAwareness.activated = true
        state.resolvedMode = "optimize"
        state.modelContextLimit = 1_000_000
        state.contextAwareness.usableCapacity = 1_000_000
        state.contextAwareness.lastTokenCount = 300_000
        // Reset-completion cooldown state (drives the inject.ts reset branch).
        state.cooldownPending = true
        state.resetActive = true
        state.phaseHadManagementTool = true
        state.contextAwareness.managementPhaseActive = true

        insertManagementContext(state, makeConfig(), noopLogger, [])
        assert.equal(state.accumulationAnchorNeedsReset, true, "reset flags the deferred re-anchor")
        assert.equal(state.accumulationCounter, 0, "reset zeroed the counter")
        assert.equal(state.persistPending, true, "cooldown convergence armed the flush")
    })
})

// ================================================================
// F4 (audit SHOULD) — DD-6 durability under forced interleavings
// ================================================================
describe("DD-6 durability — forced interleavings (F4)", () => {
    it("per-session writes are serialized; the newest snapshot wins even when writes overlap", async () => {
        const s = createSessionState()
        s.sessionId = "dd6-order"
        s.contextAwareness.activated = true
        let inFlight = 0
        let maxConcurrent = 0
        setPhysicalWriteForTests(async (tmp: string, file: string, content: string) => {
            inFlight++
            maxConcurrent = Math.max(maxConcurrent, inFlight)
            await new Promise((r) => setTimeout(r, 15)) // hold long enough to observe any overlap
            await fs.writeFile(tmp, content, "utf-8")
            await fs.rename(tmp, file)
            inFlight--
        })
        try {
            s.checkpointEpoch = 1
            const p1 = saveSessionState(s, noopLogger, []) // metadata-only snapshot epoch 1
            s.checkpointEpoch = 2
            const p2 = saveSessionState(s, noopLogger, []) // metadata-only snapshot epoch 2
            const [r1, r2] = await Promise.all([p1, p2])
            assert.equal(r1 && r2, true, "both writes succeed")
            assert.equal(maxConcurrent, 1, "per-session queue serializes writes (no overlap)")
        } finally {
            setPhysicalWriteForTests(null)
        }
        const r = createSessionState()
        await restoreFromPersistence(r, "dd6-order", noopLogger, [])
        assert.equal(r.checkpointEpoch, 2, "newest submission lands last")
    })

    it("a write failing before rename leaves the previous valid file intact (atomic rename)", async () => {
        const sid = "dd6-atomic"
        const good = createSessionState()
        good.sessionId = sid
        good.contextAwareness.activated = true
        good.checkpointEpoch = 1
        assert.equal(await saveSessionState(good, noopLogger, []), true) // valid file, epoch 1

        setPhysicalWriteForTests(async (tmp: string, _file: string, content: string) => {
            await fs.writeFile(tmp, content, "utf-8") // temp written...
            throw new Error("simulated crash before rename") // ...rename never happens
        })
        let ok: boolean
        try {
            good.checkpointEpoch = 99
            ok = await saveSessionState(good, noopLogger, [])
        } finally {
            setPhysicalWriteForTests(null)
        }
        assert.equal(ok, false, "failed write returns false")

        const r = createSessionState()
        await restoreFromPersistence(r, sid, noopLogger, [])
        assert.equal(
            r.checkpointEpoch,
            1,
            "destination unchanged — a reader never sees a torn file",
        )

        // The per-session queue still works after a failed write.
        good.checkpointEpoch = 7
        assert.equal(await saveSessionState(good, noopLogger, []), true)
        const r2 = createSessionState()
        await restoreFromPersistence(r2, sid, noopLogger, [])
        assert.equal(r2.checkpointEpoch, 7, "later save still lands through the queue")
    })
})

// ================================================================
// F5 (audit SHOULD) — save-side cadence integration (drive the REAL set-sites + coalesced flush)
// ================================================================
describe("save-side cadence integration (F5)", () => {
    function reusableReading(state: any, total: number): any[] {
        const reading = msgs(total)
        Object.assign(reading[0].info, { id: "cadence-reading", time: { created: 100 },
            providerID: state.ordinaryReadingIdentity.providerId,
            modelID: state.ordinaryReadingIdentity.modelId })
        return reading
    }
    it("checkpoint-fire arms the flush; the coalesced flush persists activated/epoch/anchor", async () => {
        const state = createSessionState()
        state.sessionId = "cp-integration"
        state.modelContextLimit = 1_000_000
        state.contextAwareness.usableCapacity = 1_000_000
        state.resolvedMode = "optimize"
        state.contextAwareness.activated = false
        state.accumulationAnchor = 500_000 // already set (no session-start seed this step)
        state.accumulationCounter = 150_000 // at the interval
        state.contextAwareness.lastTokenCount = 800_000 // previous → zero delta this step

        updateContextUsage(state, cfg(0), noopLogger, reusableReading(state, 800_000), new Set<string>(), false)
        assert.equal(state.contextAwareness.activated, true, "checkpoint activated ICM")
        assert.equal(state.checkpointEpoch, 1)
        assert.equal(state.accumulationAnchor, 800_000, "re-anchored at the zeroing count")
        assert.equal(state.persistPending, true, "checkpoint-fire armed the flush")

        await flushPendingPersistence(state, noopLogger, msgs(800_000)) // the handler's coalesced flush
        const r = createSessionState()
        await restoreFromPersistence(r, "cp-integration", noopLogger, msgs(800_000))
        assert.equal(
            r.contextAwareness.activated,
            true,
            "activated survives restart (the primary bug fix)",
        )
        assert.equal(r.checkpointEpoch, 1)
        assert.equal(r.accumulationAnchor, 800_000)
        assert.equal(r.accumulationNeedsDerive, true)
    })

    it("capacity-entry arms the flush; the coalesced flush persists activated/anchor", async () => {
        const state = createSessionState()
        state.sessionId = "cap-integration"
        state.modelContextLimit = 1_000_000
        state.contextAwareness.usableCapacity = 1_000_000
        state.resolvedMode = "optimize"
        state.contextAwareness.activated = false
        state.accumulationAnchor = 100_000

        updateContextUsage(state, cfg(90), noopLogger, reusableReading(state, 950_000), new Set<string>(), false) // thresholdPct 95 >= 90
        assert.equal(state.contextAwareness.activated, true, "capacity threshold activated ICM")
        assert.equal(state.contextAwareness.managementPhaseActive, true)
        assert.equal(state.accumulationAnchor, 950_000)
        assert.equal(state.persistPending, true, "capacity-entry armed the flush")

        await flushPendingPersistence(state, noopLogger, msgs(950_000))
        const r = createSessionState()
        await restoreFromPersistence(r, "cap-integration", noopLogger, msgs(950_000))
        assert.equal(r.contextAwareness.activated, true)
        assert.equal(r.accumulationAnchor, 950_000)
        assert.equal(r.contextAwareness.managementPhaseActive, false, "PT not restored (S38)")
    })

    it("overflow queue preflight arms the flush; activated records survive restore", async () => {
        const state = createSessionState()
        state.sessionId = "overflow-queue-integration"
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        state.phaseReason = "capacity-threshold"
        state.modelContextLimit = 50_000
        state.modelInputLimit = 50_000
        state.contextAwareness.usableCapacity = 50_000
        state.contextAwareness.lastTokenCount = 49_000
        state.contextAwareness.lastUsagePct = 98
        stageOperation(state, {
            tool: "prune",
            callIDs: ["call-preflight"],
            plannedDelta: 5_000,
            origins: new Map(),
        })
        const messages = [
            {
                info: { id: "u1", sessionID: state.sessionId, role: "user", time: { created: 1 } },
                parts: [{ type: "text", text: "user" }],
            },
            {
                info: {
                    id: "a1",
                    sessionID: state.sessionId,
                    role: "assistant",
                    time: { created: 2 },
                },
                parts: [
                    {
                        type: "tool",
                        callID: "call-preflight",
                        tool: "read",
                        state: {
                            status: "completed",
                            input: { path: "/tmp/file" },
                            output: "overflow output ".repeat(500),
                        },
                    },
                ],
            },
            {
                info: {
                    id: "a2",
                    sessionID: state.sessionId,
                    role: "assistant",
                    time: { created: 3 },
                    tokens: { input: 48_000, output: 1_000, cache: { read: 0, write: 0 } },
                },
                // CB-4 needs a provable ordered part sequence on the newest raw message, so
                // this carries the step-finish part a real assistant message always has.
                // Deliberately step-finish: `estimatePostReadingGrowthForOverflow` skips
                // step-start/step-finish, so the fixture gains CB-4 provability without
                // perturbing the projection that makes overflow trigger here.
                parts: [{ type: "step-finish", id: "sf-a2" }],
            },
        ]
        Object.assign(messages.at(-1)!.info, {
            providerID: state.ordinaryReadingIdentity.providerId,
            modelID: state.ordinaryReadingIdentity.modelId,
        })
        establishTestAcceptedReading(state, messages.at(-1)!)

        const applied = applyQueueOnOverflowPreflight(
            state,
            makeConfig(),
            noopLogger,
            messages,
            new Set<string>(),
        )

        assert.equal(applied?.opCount, 1)
        assert.equal(state.outputAuthority.outputs.revisions["call-preflight"].revisions.at(-1).representation.kind, "prune")
        assert.equal(state.persistPending, true, "preflight armed the flush")
        assert.equal(state.persistPendingReason, "overflow-queue-apply")
        await flushPendingPersistence(state, noopLogger, messages)

        const r = createSessionState()
        await restoreFromPersistence(r, "overflow-queue-integration", noopLogger, messages)
        assert.equal(r.outputAuthority.outputs.revisions["call-preflight"].revisions.at(-1).representation.kind, "prune")
        assert.equal(r.stagedOps.length, 0, "queue remains process-local after restore")
    })

    it("init-management persists initManagementUsedThisEpoch on the IPC path (A2)", async () => {
        const state = createSessionState()
        state.sessionId = "im-integration"
        state.contextAwareness.activated = true
        state.resolvedMode = "optimize"
        state.modelContextLimit = 1_000_000

        // Deterministically await the fire-and-forget A2 save via the seam — WITHOUT adding our
        // own write (so the test fails if handleInitManagement's save were removed).
        let writeDone!: () => void
        const done = new Promise<void>((res) => {
            writeDone = res
        })
        setPhysicalWriteForTests(async (tmp: string, file: string, content: string) => {
            await fs.writeFile(tmp, content, "utf-8")
            await fs.rename(tmp, file)
            writeDone()
        })
        try {
            const result = await handleInitManagement(cmdCtx(state, makeConfig()))
            assert.equal(result.success, true)
            assert.equal(state.initManagementUsedThisEpoch, true)
            await done // the A2 save physically landed
        } finally {
            setPhysicalWriteForTests(null)
        }

        const r = createSessionState()
        await restoreFromPersistence(r, "im-integration", noopLogger, cmdCtx(state, makeConfig()).messages)
        assert.equal(r.initManagementUsedThisEpoch, true, "epoch gate persisted by A2")
        assert.equal(r.contextAwareness.managementPhaseActive, false, "PT not restored")
    })

    it("E.12 reset-notice arms the flush; resetNoticeShown is persisted", async () => {
        const state = createSessionState()
        state.sessionId = "e12-integration"
        state.contextAwareness.activated = true
        state.resolvedMode = "optimize"
        state.modelContextLimit = 1_000_000
        state.contextAwareness.usableCapacity = 1_000_000
        state.contextAwareness.lastTokenCount = 400_000
        // E.12 trigger (optimize): capacityManagementOccurred && first assessment step.
        state.capacityManagementOccurred = true
        state.checkpointEpoch = 2 // partner present so resetNoticeShown restores (B2)
        state.assessmentCheckpointActive = true
        state.assessmentStepCounter = 1

        insertManagementContext(state, makeConfig(), noopLogger, [])
        assert.equal(state.resetNoticeShown, true, "E.12 fired")
        assert.equal(state.persistPending, true, "E.12 armed the flush")

        await flushPendingPersistence(state, noopLogger, [])
        const r = createSessionState()
        await restoreFromPersistence(r, "e12-integration", noopLogger, [])
        assert.equal(r.resetNoticeShown, true, "resetNoticeShown persisted (partner present)")
    })
})

describe("CP-ctx-053 Phase A — v6 epoch migration and validation", () => {
    const modelA = { providerId: "anthropic", modelId: "alias-a", apiModelId: "claude-opus-5" }
    const modelB = {
        providerId: "anthropic",
        modelId: "alias-b",
        apiModelId: "claude-sonnet-5",
    }

    function reading(identity: typeof modelA, total: number, id: string): any[] {
        return [
            {
                info: {
                    id,
                    role: "assistant",
                    providerID: identity.providerId,
                    modelID: identity.modelId,
                    time: { created: 100 },
                    tokens: {
                        input: total - 100,
                        output: 100,
                        reasoning: 7,
                        cache: { read: 0, write: 0 },
                    },
                },
                parts: [],
            },
        ]
    }

    function readyForAccounting(state: any): void {
        state.modelContextLimit = 1_000_000
        state.contextAwareness.usableCapacity = 1_000_000
        state.resolvedMode = "optimize"
    }

    it("preserves a matching legacy baseline but clears and safely re-arms unproven accumulation", async () => {
        const source = createLegacySessionState()
        source.sessionId = "cp053-legacy-match"
        const sourceRaw = reading(modelA, 900_000, "a-legacy")
        source.stats.manageTokenCounter = 5
        source.stats.totalManageTokens = 90
        source.accumulationAnchor = 10_000
        source.contextAwareness.postManagementBaseline = {
            active: true,
            baselineCount: 40_000,
            baselineUsagePct: 4,
            anchorMessageId: "a-legacy",
            anchorCreatedAt: 100,
            overflowReasoningCarry: 3,
        }
        assert.equal(await saveSessionState(source, noopLogger, sourceRaw), true)

        const restored = createLegacySessionState()
        await restoreFromPersistence(restored, source.sessionId, noopLogger, sourceRaw)
        assert.equal(restored.ordinaryCounterEpoch, null)
        assert.equal(restored.stats.counterEpoch, LEGACY_STATS_EPOCH)
        assert.equal(restored.stats.totalManageTokens, 90)
        assert.equal(restored.accumulationAnchor, undefined)
        assert.equal(restored.accumulationAnchorNeedsReset, true)
        readyForAccounting(restored)

        updateContextUsage(
            restored,
            cfg(0),
            noopLogger,
            sourceRaw,
            new Set<string>(),
            false,
        )

        assert.equal(restored.contextAwareness.postManagementBaseline?.active, true)
        assert.equal(restored.ordinaryCounterEpoch,
            buildOrdinaryCounterEpoch({ ...modelA, apiModelId: null }, undefined, LEGACY_STRUCTURE_REVISION),
            "the migrated pre-binding HOLD adopts v1, not the fresh-reading v3 default")
        assert.equal(restored.accumulationCounter, 0)
        assert.equal(restored.accumulationAnchor, undefined)
        assert.equal(restored.accumulationAnchorNeedsReset, true)
    })

    it("restores a same-reading accepted binding without catalog (baseline is not identity evidence)", async () => {
        const source = createLegacySessionState()
        establishTestOrdinaryEpoch(source, modelA)
        source.sessionId = "cp053-same-exact"
        const sourceRaw = reading(modelA, 900_000, "a-exact")
        readyForAccounting(source)
        await observeTestReadingRequest(source, "a-exact", modelA)
        updateContextUsage(source, cfg(0), noopLogger, sourceRaw, new Set(), false)
        source.accumulationAnchor = 12_000
        // CP-ctx-068 R2 saves the EFFECTIVE anchor (lastTokenCount - accumulationCounter); a
        // coherent counter keeps the pinned 12K: 900K - 888K.
        source.accumulationCounter = 888_000
        source.contextAwareness.postManagementBaseline = {
            active: true,
            baselineCount: 40_000,
            baselineUsagePct: 4,
            anchorMessageId: "a-exact",
            anchorCreatedAt: 100,
            overflowReasoningCarry: 3,
        }
        assert.equal(await saveSessionState(source, noopLogger, sourceRaw), true)

        const restored = createLegacySessionState()
        await restoreFromPersistence(restored, source.sessionId, noopLogger, sourceRaw)
        readyForAccounting(restored)
        restored.sessionId = source.sessionId
        assert.equal(restored.modelLimitsFor, null, "catalog/request observation is not persisted")

        updateContextUsage(
            restored,
            cfg(0),
            noopLogger,
            sourceRaw,
            new Set<string>(),
            false,
        )

        assert.equal(restored.ordinaryCounterEpoch, buildOrdinaryCounterEpoch(modelA))
        assert.deepEqual(restored.ordinaryReadingIdentity, modelA)
        assert.equal(restored.contextAwareness.postManagementBaseline?.active, true)
        assert.equal(restored.accumulationAnchor, 12_000)
        // CP-ctx-068 R2: the rebuild runs at the first ordinary counted step, held or clean.
        assert.equal(restored.accumulationNeedsDerive, false, "rebuilt at the first ordinary counted step")
        assert.equal(restored.accumulationCounter, restored.contextAwareness.lastTokenCount! - 12_000)
    })

    it("takes a different accepted reading raw and stamps the new epoch", async () => {
        const source = createLegacySessionState()
        establishTestOrdinaryEpoch(source, modelA)
        source.sessionId = "cp053-different-reading"
        const sourceRaw = reading(modelA, 700_000, "a-old")
        source.contextAwareness.postManagementBaseline = {
            active: true,
            baselineCount: 700_000,
            baselineUsagePct: 70,
            anchorMessageId: "a-old",
            anchorCreatedAt: 50,
            overflowReasoningCarry: 99,
        }
        await saveSessionState(source, noopLogger, sourceRaw)

        const restored = createLegacySessionState()
        await restoreFromPersistence(restored, source.sessionId, noopLogger, sourceRaw)
        readyForAccounting(restored)
        restored.modelLimitsFor = modelB
        restored.sessionId = source.sessionId
        await observeTestReadingRequest(restored, "b-new", modelB)
        updateContextUsage(
            restored,
            cfg(0),
            noopLogger,
            reading(modelB, 80_000, "b-new"),
            new Set<string>(),
            false,
        )

        assert.equal(restored.contextAwareness.lastTokenCount, 80_000)
        assert.equal(restored.contextAwareness.postManagementBaseline, null)
        assert.equal(restored.ordinaryCounterEpoch, buildOrdinaryCounterEpoch(modelB))
        assert.equal(restored.accumulationAnchor, 80_000)
    })

    it("rejects malformed epoch fields independently of the CP-051 marker", async () => {
        for (const field of ["ordinaryCounterEpoch", "stats.counterEpoch"] as const) {
            const state = createSessionState()
            const raw: any = snapshotPersistedSessionState(state)
            if (field === "ordinaryCounterEpoch") raw.session.ordinaryCounterEpoch = "not-canonical"
            else raw.session.stats.counterEpoch = "not-canonical"
            const id = `cp053-invalid-${field.replace(".", "-")}`
            await fs.mkdir(ICM_DIR, { recursive: true })
            await fs.writeFile(join(ICM_DIR, `${id}.json`), JSON.stringify(raw), "utf8")

            await assert.rejects(loadSessionState(id, noopLogger), PersistedStateError)
            assert.equal(raw.outputRepresentationAuthority, COMPRESSION_OMISSION_AUTHORITY)
            assert.equal(raw.persistedVersion, PERSISTED_VERSION)
        }
    })
})

describe("CP-ctx-053 Phase A — epoch-scoped stats aggregation", () => {
    it("scopes numeric totals but keeps evidenced current counts all-era", async () => {
        const originalXdg = process.env.XDG_DATA_HOME
        const root = join(tmpdir(), `icm-cp053-stats-${process.pid}-${Date.now()}`)
        const currentDir = join(root, "opencode", "storage", "plugin", "icm")
        const legacyDir = join(root, "opencode", "storage", "plugin", "dcp")
        const epochA = buildOrdinaryCounterEpoch({
            providerId: "anthropic",
            modelId: "alias-a",
            apiModelId: "claude-opus-5",
        })
        const epochB = buildOrdinaryCounterEpoch({
            providerId: "anthropic",
            modelId: "alias-b",
            apiModelId: "claude-sonnet-5",
        })
        process.env.XDG_DATA_HOME = root
        try {
            const rawBySession = new Map<string, any[]>()
            const save = async (id: string, configure: (state: any) => void, calls: string[] = []) => {
                const state = createLegacySessionState()
                state.sessionId = id
                configure(state)
                const raw = calls.length > 0 ? [{
                    info: { id: `${id}-owner`, role: "assistant", time: { created: 1 } },
                    parts: calls.map((callID) => ({ id: `${callID}-part`, type: "tool", callID,
                        tool: "read", state: { status: "completed", input: {}, output: "body",
                            title: "read", metadata: {}, time: { start: 1, end: 2 } } })),
                }] : []
                rawBySession.set(id, raw)
                assert.equal(await saveSessionState(state, noopLogger, raw), true)
            }
            await save("a-current", (state) => {
                state.ordinaryCounterEpoch = epochA
                state.stats.counterEpoch = epochA
                state.stats.totalManageTokens = 10
                seedCurrentOutputRepresentation(state, { callId: "tool-a" })
            }, ["tool-a"])
            await save("b-current", (state) => {
                state.ordinaryCounterEpoch = epochB
                state.stats.counterEpoch = epochB
                state.stats.totalManageTokens = 20
            })
            await save("a-zero-managed", (state) => {
                state.ordinaryCounterEpoch = epochA
                state.stats.counterEpoch = epochA
                seedCurrentOutputRepresentation(state, { callId: "tool-zero" })
            }, ["tool-zero"])
            await save("a-pending", (state) => {
                state.ordinaryCounterEpoch = epochA
                state.stats.counterEpoch = epochA
                state.stats.manageTokenCounter = 2
            })
            await save("empty", (state) => {
                state.ordinaryCounterEpoch = epochA
                state.stats.counterEpoch = epochA
            })

            await fs.mkdir(legacyDir, { recursive: true })
            const duplicate = createLegacySessionState()
            duplicate.stats.counterEpoch = LEGACY_STATS_EPOCH
            duplicate.stats.totalManageTokens = 999
            await fs.writeFile(
                join(legacyDir, "a-current.json"),
                JSON.stringify(snapshotPersistedSessionState(duplicate)),
                "utf8",
            )

            const result = await loadAllSessionStats(
                noopLogger,
                async (id: string) => rawBySession.get(id) ?? [],
                epochA,
            )
            assert.deepEqual(result, {
                totalTokens: 10,
                totalTools: 2,
                totalMessages: 0,
                sessionCount: 5,
                selectedEpoch: epochA,
                omittedEpochSidecars: 1,
            })
            assert.equal(existsSync(join(currentDir, "a-current.json")), true)
        } finally {
            process.env.XDG_DATA_HOME = originalXdg
            await fs.rm(root, { recursive: true, force: true })
        }
    })
})

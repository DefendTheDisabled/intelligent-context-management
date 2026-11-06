import { describe, it, after } from "node:test"
import assert from "node:assert/strict"
import { buildManagementActiveView } from "../lib/messages/target-classification.js"
import { getCanonicalBody } from "../lib/messages/active-representation.js"
import { readFile, readdir, rm } from "node:fs/promises"
import { tmpdir } from "os"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { createTestSessionState as createSessionState, TEST_ORDINARY_READING, establishTestAcceptedReading } from "./ordinary-epoch-fixture.js"
import { seedCurrentOutputRepresentation } from "./output-authority-fixtures.js"
import {
    installStagedQueue,
    isExplicitQueueApplicationInFlight,
    logQueueExecuted,
    prepareDegradedCommitCandidate,
    prepareStagedQueue,
    QueueApplicationInFlightError,
    runWithExplicitQueueApplicationFence,
    settleFailedManagementAttempt,
    stageOperation,
    stagedTotals,
    valueQueueApplication,
} from "../lib/state/staged-queue.js"
import { createExecuteTool, createDistillTool } from "./kernel-tool-context.js"
import { projectPostInstallState } from "../lib/tools/execute.js"
import { runDurableMutation, runLocalMutation } from "../lib/state/mutation-lane.js"
import { completeAppliedReset } from "../lib/state/phase-lifecycle.js"
import { saveSessionState, snapshotPersistedSessionState } from "../lib/state/persistence.js"
import { CorePreInstallRefusal } from "../lib/host/v2/records/errors.js"
import type { SessionState } from "../lib/state/types.js"
import type { PreApplyEvidenceCapture } from "../lib/state/reset-eligibility.js"

// STORAGE ISOLATION — this suite drives the execute/persist path, so a write must never reach
// the operator's live deployed corpus. Rationale and the per-call resolution that makes a
// top-level assignment sufficient: `persistence.ts`, `storageBase()`.
const TEST_XDG = join(tmpdir(), `icm-execpersist-${process.pid}-${Date.now()}`)
// DELIBERATELY NOT RESTORED in the hook — see `storageBase()`. A restore hands the live path
// back during `saveSessionState`'s await, and the fire-and-forget write lands in the real corpus
// anyway.
process.env.XDG_DATA_HOME = TEST_XDG
after(async () => {
    await rm(TEST_XDG, { recursive: true, force: true })
})

/**
 * CP-036 §4.2 capture for fixtures that are NOT about capacity evidence.
 *
 * These tests pin persist-before-install byte-equality. A NON-qualifying capture is the
 * faithful choice: it leaves `capacityManagementOccurred` false in both the projection and
 * live state, so what each test asserts is unchanged by §4's arrival. Evidence-in-the-candidate
 * has its own coverage in `tests/reset-evidence.test.ts`.
 */
const noEvidence = (): PreApplyEvidenceCapture => ({
    wasResetActive: false,
    phaseReason: null,
    preApplyThresholdPct: 0,
    managementPhaseThreshold: 0,
    applyPath: "explicit",
})

/**
 * CP-038 §2.14 / ML-3 — the PROJECTION half of persist-before-install.
 *
 * `tests/mutation-lane.test.ts` (1b) already pins `runDurableMutation` itself: fail-closed
 * persist, prepare-before-persist ordering, F-79 tombstone, exclusion, and the
 * promote-erasure pair with its negative control. Those use SYNTHETIC mutations, so they
 * prove the property of the primitive.
 *
 * What arrived with the execute-path routing, and what nothing else covers, is the
 * candidate `SessionState` handed to `persist`. `saveSessionState` snapshots synchronously
 * from a live object, so persisting "the state as it will be" requires projecting it — and
 * a projection that DIVERGES from what install actually does would persist bytes that
 * never become true. The whole ordering guarantee rests on that equality, and no type can
 * enforce it.
 */

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
}

const prepareReady = (state: SessionState, msgs: any[]) =>
    prepareDegradedCommitCandidate(
        state,
        prepareStagedQueue(state, msgs, noopLogger),
        null,
    )

function makeConfig(): any {
    return {
        manageNotification: "detailed",
        manageNotificationType: "chat",
        protectedFilePatterns: [],
        protectedUserMessages: true,
        compactionAuto: false,
        contextAwareness: {
            enabled: true,
            stepProtection: 0,
        },
        tools: {
            settings: { protectedTools: ["task", "write", "edit", "question"] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: ["task"] },
            prune: { permission: "allow" },
        },
        stepProtection: { enabled: false, steps: 4 },
        commands: { enabled: true, protectedTools: [] },
    }
}

function toolPart(callID: string, output = "OUTPUT ".repeat(60)): any {
    return {
        type: "tool",
        callID,
        tool: "read",
        state: { status: "completed", input: { filePath: `${callID}.txt` }, output },
    }
}

function messages(): any[] {
    return [
        {
            info: { id: "u1", role: "user", time: { created: 100 } },
            parts: [{ type: "text", text: "do it" }],
        },
        {
            info: {
                id: "a1",
                role: "assistant",
                providerID: TEST_ORDINARY_READING.providerId,
                modelID: TEST_ORDINARY_READING.modelId,
                time: { created: 200 },
                tokens: { input: 1000, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
            },
            parts: [toolPart("c1"), toolPart("c2"), { type: "step-finish", id: "sf1" }],
        },
    ]
}

function toolClient(rawMessages: any[]): any {
    return {
        session: {
            messages: async () => ({ data: rawMessages }),
            prompt: async () => {},
        },
        tui: { showToast: async () => {} },
    }
}

function manageToolContext(state: SessionState, rawMessages: any[]): any {
    // The real execute cases must reach the writer/fence, not fail on an unqualified 1.2K
    // reading beside their seeded 50K scalar. Do not repair deliberately sessionless states.
    if (state.sessionId && !state.acceptedReadingBinding) {
        const reading = rawMessages.find((m) => m.info.id === "a1")
        reading.info.tokens.input = state.contextAwareness.lastTokenCount! - reading.info.tokens.output
        establishTestAcceptedReading(state, reading)
    }
    return {
        client: toolClient(rawMessages),
        config: makeConfig(),
        workingDirectory: "",
        logger: noopLogger,
        getState: () => state,
    }
}

function addManageableOutput(
    state: SessionState,
    rawMessages: any[],
    callID: string,
    ref: string,
): void {
    const assistant = rawMessages.find((message) => message.info?.role === "assistant")
    const finish = assistant.parts.pop()
    assistant.parts.push(toolPart(callID), finish)
    state.manageableIdMap.set(ref, callID)
    state.manageableIdMapFrozen = true
    state.toolParameters.set(callID, {
        tool: "read",
        parameters: { filePath: `${callID}.txt` },
        status: "completed",
        step: 0,
        tokenCount: 200,
    })
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve!: () => void
    const promise = new Promise<void>((done) => {
        resolve = done
    })
    return { promise, resolve }
}

const FENCE_REJECTION =
    "execute-management is applying the staged queue; this operation was not queued. " +
    "Re-run it after execute-management finishes if management is still active."

function queueCommitSnapshot(state: SessionState): unknown {
    return {
        stagedOps: structuredClone(state.stagedOps),
        stagedPrimaryTargets: [...state.stagedPrimaryTargets].sort(),
        totals: stagedTotals(state),
        composedPlan: structuredClone(state.composedPlan),
        planGeneration: state.planGeneration,
        executeCompletedPendingExit: state.executeCompletedPendingExit,
        managementActivityGeneration: state.managementActivityGeneration,
    }
}

/** A session with a queue staged and enough accounting state that the baseline arms. */
function seeded(sessionId: string | null = "ses_proj"): SessionState {
    const state = createSessionState()
    state.sessionId = sessionId
    state.modelContextLimit = 200_000
    state.contextAwareness.lastTokenCount = 50_000
    state.contextAwareness.lastUsagePct = 25
    state.contextAwareness.managementPhaseActive = true

    stageOperation(state, {
        tool: "prune",
        callIDs: ["c1"],
        plannedDelta: 400,
        origins: new Map(),
    } as any)
    stageOperation(state, {
        tool: "extract-distill",
        callID: "c2",
        replacementText: "distilled",
        originalTokens: 500,
        replacementTokens: 20,
        plannedDelta: 480,
        origins: new Map(),
    } as any)

    return state
}

/**
 * The bytes `saveSessionState` would write, EXCLUDING `lastUpdated`.
 *
 * `snapshotPersistedSessionState` stamps `lastUpdated` from the clock at snapshot time
 * rather than carrying it in state, so two snapshots taken microseconds apart differ there
 * by construction — observed as a 1 ms delta while every other field matched exactly.
 *
 * It is therefore not a projectable field, and excluding it does not weaken the assertion:
 * the real path snapshots ONCE (the projection is what gets written; live state is never
 * snapshotted at install time), so this divergence exists only inside this test's
 * comparison. Every field install actually produces is still compared.
 */
function persistedBytes(state: SessionState): string {
    const snapshot = snapshotPersistedSessionState(state, undefined)
    const { lastUpdated, ...session } = snapshot.session
    void lastUpdated
    return JSON.stringify({ ...snapshot, session })
}

describe("CP-ctx-052 BIR-1 — explicit queue-application fence", () => {
    it("rejects before every queue/generation/gate mutation and does not consume a seq", async () => {
        const state = seeded("ses_bir1_direct")
        state.executeCompletedPendingExit = true
        const hold = deferred()
        const fenced = runWithExplicitQueueApplicationFence(state, () => hold.promise)

        assert.equal(
            isExplicitQueueApplicationInFlight(state),
            true,
            "the holder raised synchronously",
        )
        const before = queueCommitSnapshot(state)

        assert.throws(
            () =>
                stageOperation(state, {
                    tool: "prune",
                    callIDs: ["callb1"],
                    plannedDelta: 100,
                    origins: new Map(),
                } as any),
            (error: unknown) => {
                assert.ok(error instanceof QueueApplicationInFlightError)
                assert.equal(error.message, FENCE_REJECTION)
                assert.equal(error.name, "QueueApplicationInFlightError")
                return true
            },
        )
        assert.deepEqual(
            queueCommitSnapshot(state),
            before,
            "rejection must precede supersession, plan/gate writes, generation advance, and append",
        )

        hold.resolve()
        await fenced
        assert.equal(isExplicitQueueApplicationInFlight(state), false)

        const accepted = stageOperation(state, {
            tool: "prune",
            callIDs: ["callb1"],
            plannedDelta: 100,
            origins: new Map(),
        } as any)
        assert.equal(
            accepted.operation.seq,
            3,
            "the rejected attempt consumed no sequence position",
        )
    })

    it("is ref-counted: one of two overlapping holders cannot reopen staging", async () => {
        const state = createSessionState()
        const firstHold = deferred()
        const secondHold = deferred()
        const first = runWithExplicitQueueApplicationFence(state, () => firstHold.promise)
        const second = runWithExplicitQueueApplicationFence(state, () => secondHold.promise)

        const attempt = () =>
            stageOperation(state, {
                tool: "prune",
                callIDs: ["callb1"],
                plannedDelta: 1,
                origins: new Map(),
            } as any)

        assert.throws(attempt, QueueApplicationInFlightError)
        firstHold.resolve()
        await first
        assert.equal(
            isExplicitQueueApplicationInFlight(state),
            true,
            "the second holder still fences",
        )
        assert.throws(attempt, QueueApplicationInFlightError)

        secondHold.resolve()
        await second
        assert.equal(isExplicitQueueApplicationInFlight(state), false)
        assert.equal(attempt().operation.seq, 1, "staging reopens only after the final release")
    })

    it("releases on failure; a post-release stage survives subsequent failure settlement", async () => {
        const state = seeded("ses_bir1_failed_holder")
        const boom = new Error("prepare failed")

        await assert.rejects(
            runWithExplicitQueueApplicationFence(state, async () => {
                throw boom
            }),
            (error: unknown) => error === boom,
        )
        assert.equal(
            isExplicitQueueApplicationInFlight(state),
            false,
            "finally released the failed holder",
        )

        const accepted = stageOperation(state, {
            tool: "prune",
            callIDs: ["callb1"],
            plannedDelta: 100,
            origins: new Map(),
        } as any)
        settleFailedManagementAttempt(state, noopLogger, { stage: "persist", error: boom })

        assert.deepEqual(
            state.stagedOps.map((operation) => operation.seq),
            [1, 2, accepted.operation.seq],
            "failure settlement retains both the prepared queue and the tail admitted after release",
        )
        assert.equal(state.stagedPrimaryTargets.has("callb1"), true)
        assert.equal(state.turnHasUnresolvedManagementRetry, true)
    })

    it("the real persist window rejects a two-target distill atomically, then reopens", async () => {
        const sessionId = "ses_bir1_real_execute"
        const state = seeded(sessionId)
        const rawMessages = messages()
        addManageableOutput(state, rawMessages, "callb1", "msg0001-callb1")
        addManageableOutput(state, rawMessages, "callb2", "msg0001-callb2")
        state.executeCompletedPendingExit = true

        const persistEntered = deferred()
        const releasePersist = deferred()
        let executePromise: Promise<unknown> | null = null

        try {
            // 3.x's persist window is execute's Core commit (S-31; v1 held the sidecar's
            // physical write here). The gate holds that commit open.
            const ctx = {
                ...manageToolContext(state, rawMessages),
                commitPolicyGraph: async () => {
                    persistEntered.resolve()
                    await releasePersist.promise
                },
            }
            const executeTool = createExecuteTool(ctx) as any
            const distillTool = createDistillTool(ctx) as any
            executePromise = executeTool.execute({}, { sessionID: sessionId, messageID: "a1" })
            await persistEntered.promise

            assert.equal(isExplicitQueueApplicationInFlight(state), true)
            const beforeAttempt = queueCommitSnapshot(state)
            await assert.rejects(
                distillTool.execute(
                    {
                        targets: [
                            { id: "msg0001-callb1", distillation: "first distilled body" },
                            { id: "msg0001-callb2", distillation: "second distilled body" },
                        ],
                    },
                    { sessionID: sessionId, messageID: "" },
                ),
                (error: unknown) => {
                    assert.ok(error instanceof QueueApplicationInFlightError)
                    assert.equal(error.message, FENCE_REJECTION)
                    return true
                },
            )
            assert.deepEqual(
                queueCommitSnapshot(state),
                beforeAttempt,
                "the synchronous multi-target loop cannot leave a first target staged",
            )
            assert.equal(
                state.lastManagementSucceeded,
                false,
                "the real tool catch reverses its optimistic pre-stage success assignment",
            )

            releasePersist.resolve()
            await executePromise
            executePromise = null

            assert.equal(isExplicitQueueApplicationInFlight(state), false)
            assert.equal(buildManagementActiveView(state, rawMessages, ["c1"]).get("c1")?.kind, "journal-prune", "the pre-fence prune was applied")
            assert.equal(
                getCanonicalBody(buildManagementActiveView(state, rawMessages, ["c2"]).get("c2")!),
                "distilled",
                "the pre-fence distill was applied",
            )
            assert.equal(state.stagedOps.length, 0, "only the prepared queue was consumed")

            const retry = await distillTool.execute(
                {
                    targets: [
                        { id: "msg0001-callb1", distillation: "first distilled body" },
                        { id: "msg0001-callb2", distillation: "second distilled body" },
                    ],
                },
                { sessionID: sessionId, messageID: "" },
            )
            assert.match(retry, /^Queued extract-distill for 2 target\(s\):/)
            assert.deepEqual(
                state.stagedOps.map((operation) => operation.seq),
                [1, 2],
                "the same batch stages normally after execute finishes",
            )
        } finally {
            releasePersist.resolve()
            if (executePromise) await executePromise.catch(() => undefined)
        }
    })

    it("the real explicit path releases the fence after persistence failure and retains the queue", async () => {
        const sessionId = "ses_bir1_real_failure"
        const state = seeded(sessionId)
        const rawMessages = messages()

        {
            // 3.x's persist is execute's Core commit; its refusal is the typed pre-install error
            // (S-31; v1 failed the sidecar's physical write and threw QueuePersistFailedError).
            const executeTool = createExecuteTool({
                ...manageToolContext(state, rawMessages),
                commitPolicyGraph: async () => {
                    throw new CorePreInstallRefusal("physical write failed")
                },
            }) as any
            await assert.rejects(
                executeTool.execute({}, { sessionID: sessionId, messageID: "a1" }),
                (error: unknown) =>
                    error instanceof CorePreInstallRefusal && error.detail === "physical write failed",
            )
            assert.equal(isExplicitQueueApplicationInFlight(state), false)
            assert.deepEqual(
                state.stagedOps.map((operation) => operation.seq),
                [1, 2],
                "the failed application retained its entire prepared queue",
            )

            const tail = stageOperation(state, {
                tool: "prune",
                callIDs: ["callb1"],
                plannedDelta: 100,
                origins: new Map(),
            } as any)
            assert.equal(
                tail.operation.seq,
                3,
                "staging is admitted after the failed execute releases",
            )
            assert.deepEqual(
                state.stagedOps.map((operation) => operation.seq),
                [1, 2, 3],
            )
        }
    })

    it("has one production wrapper caller, and overflow imports or calls none", async () => {
        const libRoot = fileURLToPath(new URL("../lib", import.meta.url))
        const sourceFiles: string[] = []
        const collect = async (directory: string): Promise<void> => {
            for (const entry of await readdir(directory, { withFileTypes: true })) {
                const path = join(directory, entry.name)
                if (entry.isDirectory()) await collect(path)
                else if (entry.isFile() && entry.name.endsWith(".ts")) sourceFiles.push(path)
            }
        }
        await collect(libRoot)

        const callPattern = /\brunWithExplicitQueueApplicationFence\s*(?:<[^>]+>)?\s*\(/g
        const countCalls = (source: string): number => [...source.matchAll(callPattern)].length
        assert.equal(
            countCalls("runWithExplicitQueueApplicationFence(state, fn)"),
            1,
            "positive control: the checker sees an invocation",
        )
        assert.equal(
            countCalls("runWithExplicitQueueApplicationFence"),
            0,
            "negative control: an import/name mention is not a call",
        )

        const hits: Array<{ path: string; count: number }> = []
        for (const path of sourceFiles) {
            const count = countCalls(await readFile(path, "utf8"))
            if (count > 0) hits.push({ path: relative(libRoot, path).replaceAll("\\", "/"), count })
        }
        assert.deepEqual(hits, [
            { path: "state/staged-queue.ts", count: 1 },
            { path: "tools/execute.ts", count: 1 },
        ])
    })
})

describe("persist-before-install: the persisted projection equals what install produces", () => {
    it("projected persisted bytes are byte-identical to live persisted bytes after install", () => {
        const live = seeded()
        const msgs = messages()
        const now = 1_700_000_000_000

        const prepared = prepareReady(live, msgs)
        const projected = projectPostInstallState(live, prepared, null, now, noEvidence(), makeConfig(), msgs, valueQueueApplication(prepared, null))

        // The projection is built BEFORE install, so live must still be untouched here.
        assert.deepEqual(live.outputAuthority.outputs.revisions, {}, "prepare/projection must not mutate live")

        installStagedQueue(live, prepared)
        live.lastManagementSucceeded = true
        live.contextAwareness.lastManagementTimestamp = now
        // armCumulativeBaseline is private; the projection ran it, so mirror its observable
        // effect by copying the armed baseline. Equality of everything ELSE is the assertion.
        live.contextAwareness.postManagementBaseline =
            projected.contextAwareness.postManagementBaseline
        live.executeCompletedPendingExit = true

        assert.equal(
            persistedBytes(projected),
            persistedBytes(live),
            "what was persisted must be exactly what install produces",
        )
    })

    it("POSITIVE CONTROL: the same comparison detects a projection that drifts", () => {
        const live = seeded()
        const msgs = messages()
        const prepared = prepareReady(live, msgs)
        const projected = projectPostInstallState(live, prepared, null, 1, noEvidence(), makeConfig(), msgs, valueQueueApplication(prepared, null))

        installStagedQueue(live, prepared)

        // Introduce exactly the kind of divergence the test above must catch: a persisted
        // field present in one and not the other.
        seedCurrentOutputRepresentation(projected, { callId: "c-drifted" })

        assert.notEqual(
            persistedBytes(projected),
            persistedBytes(live),
            "the instrument must report divergence, or the equality assertion proves nothing",
        )
    })

    it("the projection is a throwaway: installing it leaves live state untouched", () => {
        const live = seeded()
        const msgs = messages()
        const before = persistedBytes(live)

        const prepared = prepareReady(live, msgs)
        projectPostInstallState(live, prepared, null, 1, noEvidence(), makeConfig(), msgs, valueQueueApplication(prepared, null))

        assert.equal(
            persistedBytes(live),
            before,
            "building the candidate must not change the session it is projected from",
        )
    })
})

describe("prepare leaves live persisted state clean, so a persist failure applies nothing", () => {
    it("prepare mutates no persisted field", () => {
        const live = seeded()
        const msgs = messages()
        const before = persistedBytes(live)

        prepareStagedQueue(live, msgs, noopLogger)

        assert.equal(
            persistedBytes(live),
            before,
            "if prepare wrote persisted state, a throw before install would already have applied",
        )
    })

    it("POSITIVE CONTROL: install does change those same persisted fields", () => {
        const live = seeded()
        const msgs = messages()
        const before = persistedBytes(live)

        installStagedQueue(live, prepareReady(live, msgs))

        assert.notEqual(
            persistedBytes(live),
            before,
            "the comparison must be able to see an application, or the test above is vacuous",
        )
    })

    /**
     * F-16 — the guard the projection's own claim needs.
     *
     * `projectPostInstallState` says its faithfulness is STRUCTURAL: it runs the real
     * `installStagedQueue` over shallow-cloned containers, so "a field added to install lands
     * in the projection automatically." That is true only for fields INSIDE the containers it
     * happens to clone. The coupling moved from field granularity to CONTAINER granularity;
     * it did not disappear. A future install write to an un-cloned container — `promotedCallIds`,
     * `messageRefs`, `manageableIdMap` — would write through to live state during `prepare`,
     * BEFORE `persist`, silently breaking "did not persist ⇒ did not apply".
     *
     * The test above cannot see that: it compares PERSISTED bytes, and every container at
     * risk is process-local under QF-3 — which is also exactly the class DD-61's
     * discriminating interleaving is about. So the residue was precise, and a comment
     * narrowing the claim would have documented the hole rather than closed it.
     *
     * CAVEAT, stated because it bounds what this proves: `Object.freeze` does not stop
     * `Map.set` or `Set.add`. Freezing alone would catch only property assignment, so the
     * mutating methods of every live Map/Set are replaced with throwing stubs as well. The
     * two together cover both ways an un-cloned container can be written.
     */
    function trapLiveWrites(live: SessionState): void {
        const seen = new Set<unknown>()
        const trap = (node: any): void => {
            if (node === null || typeof node !== "object" || seen.has(node)) return
            seen.add(node)
            if (node instanceof Map || node instanceof Set) {
                // Held as a fresh `any`: the `instanceof` narrows `node` to `Map | Set`, which
                // has no string index signature, so the assignment below needs the wider view.
                const container = node as unknown as Record<string, unknown>
                const label = node.constructor.name
                for (const method of ["set", "add", "delete", "clear"]) {
                    if (typeof container[method] === "function") {
                        container[method] = () => {
                            throw new Error(`live ${label}.${method} was written`)
                        }
                    }
                }
                return
            }
            for (const value of Object.values(node)) trap(value)
            Object.freeze(node)
        }
        trap(live)
    }

    it("prepare's projection writes through to NO live container, persisted or process-local", () => {
        const live = seeded()
        const msgs = messages()
        // Obligation 1 (`managementActivityGeneration++`) is a deliberate live write and
        // belongs to prepare, so the trap arms after it — the claim under test is about the
        // PROJECTION, not about prepare as a whole.
        const prepared = prepareReady(live, msgs)
        trapLiveWrites(live)

        assert.doesNotThrow(() =>
            projectPostInstallState(live, prepared, null, 1_234, noEvidence(), makeConfig(), msgs, valueQueueApplication(prepared, null)),
        )
    })

    it("POSITIVE CONTROL: the same trap catches the real install writing live state", () => {
        // Without this the test above passes on an instrument that sees nothing. The real
        // install writes the very containers the projection must not, so it must trip the
        // trap — which is what makes the projection's clean pass evidence rather than silence.
        const live = seeded()
        const msgs = messages()
        const prepared = prepareReady(live, msgs)
        trapLiveWrites(live)

        assert.throws(() => installStagedQueue(live, prepared))
    })
})

describe("saveSessionState's boolean carries two meanings", () => {
    it("returns false for a state with no sessionId WITHOUT attempting a write", async () => {
        // persistence.ts:353 — the bare early return. This is the premise the persist guard
        // rests on: `false` here means "no sidecar exists", not "the write failed", and
        // treating it as failure would refuse management in any session without an id.
        const noSession = seeded(null)
        assert.equal(await saveSessionState(noSession, noopLogger, messages()), false)
    })

    it("POSITIVE CONTROL: the same predicate distinguishes a state that DOES carry an id", () => {
        assert.equal(seeded(null).sessionId, null)
        assert.equal(seeded("ses_real").sessionId, "ses_real")
    })
})

// ================================================================
// CP-036 C-06 — the reset capture through `projectPostInstallState`
// ================================================================

describe("CP-036 §6.1 (C-06) — reset completion is in the persisted bytes, before install", () => {
    /**
     * The §13.5 fidelity audit recorded C-06 as absent: every existing projection test passes
     * `wasResetActive: false`, so the reset branch of `projectPostInstallState` — the one that
     * calls `settleAppliedReset` — was never exercised, and nothing proved the candidate and the
     * live completion agree.
     *
     * This is also design audit F-3's mechanical guard. The settle/complete split is
     * ENUMERATION-COUPLED: `projectPostInstallState` deliberately avoids enumerating install's
     * fields ("faithfulness is STRUCTURAL, not remembered"), but the split reintroduces exactly
     * that coupling one layer up. If a future CP adds a PERSISTED field to `exitManagementPhase`,
     * the live path writes it and the candidate silently does not — no error, no failing test,
     * and a sidecar that disagrees with live state after every completion. The diff below fails
     * immediately in that case, which converts the documented exception from a comment into the
     * single declared difference.
     */
    const resetEvidence = (): PreApplyEvidenceCapture => ({
        wasResetActive: true,
        phaseReason: "in-session-reset",
        preApplyThresholdPct: 25,
        managementPhaseThreshold: 90,
        applyPath: "explicit",
    })

    /** `seeded()` plus an active reset. 50,000 of 200,000 is 25%, so the apply completes. */
    function seededReset(sessionId: string | null = "ses_reset_proj"): SessionState {
        const state = seeded(sessionId)
        state.resetActive = true
        state.allPromoted = true
        state.phaseReason = "in-session-reset"
        state.promotedCallIds.add("toolu_granted")
        state.manageableIdMap.set("msg0001-aaaaaa", "toolu_granted")
        return state
    }

    /** Every persisted path whose value differs, so a NEW field reports itself by name. */
    function persistedDiff(a: SessionState, b: SessionState): string[] {
        const strip = (s: SessionState) => {
            const snapshot = snapshotPersistedSessionState(s, undefined)
            const { lastUpdated, ...session } = snapshot.session
            void lastUpdated
            return { ...snapshot, session }
        }
        const differing: string[] = []
        const walk = (x: any, y: any, path: string): void => {
            const plain = (v: any) =>
                v !== null && typeof v === "object" && !Array.isArray(v) && v.constructor === Object
            if (plain(x) && plain(y)) {
                for (const key of new Set([...Object.keys(x), ...Object.keys(y)])) {
                    walk(x[key], y[key], path ? `${path}.${key}` : key)
                }
                return
            }
            if (JSON.stringify(x) !== JSON.stringify(y)) differing.push(path)
        }
        walk(strip(a), strip(b), "")
        return differing.sort()
    }

    /** The live half: install, the generic assignments, then the full completion. */
    function completeLive(live: SessionState, prepared: any, projected: SessionState, now: number) {
        installStagedQueue(live, prepared)
        live.lastManagementSucceeded = true
        live.contextAwareness.lastManagementTimestamp = now
        live.postManagementBaselineNeedsValidation = false
        // `armCumulativeBaseline` is private; the projection ran it, so mirror its observable
        // effect exactly as the neighbouring fixtures do. Equality of everything ELSE is the point.
        live.contextAwareness.postManagementBaseline =
            projected.contextAwareness.postManagementBaseline
        completeAppliedReset(live, now)
    }

    it("the candidate and the live completion differ ONLY in the documented diagnostic", () => {
        const live = seededReset()
        const msgs = messages()
        const now = 1_700_000_000_000

        const prepared = prepareReady(live, msgs)
        const projected = projectPostInstallState(
            live, prepared, null, now, resetEvidence(), makeConfig(), msgs, valueQueueApplication(prepared, null),
        )

        assert.equal(live.resetActive, true, "building the candidate must not settle live state")
        assert.equal(live.resetCount, 0)

        completeLive(live, prepared, projected, now)

        assert.deepEqual(
            persistedDiff(projected, live),
            ["session.contextAwareness.managementPhaseActive"],
            "the ONE documented write-only diagnostic — any other divergence is a new coupling",
        )
    })

    it("and that one difference is real: the candidate holds true, live holds false", () => {
        // Names the exception rather than merely tolerating it, so a future reader can see which
        // way it points. `snapshotPersistedSessionState` documents the field as written but never
        // read back, which is what makes the divergence harmless.
        const live = seededReset("ses_reset_diag")
        const msgs = messages()
        const prepared = prepareReady(live, msgs)
        const projected = projectPostInstallState(
            live, prepared, null, 1, resetEvidence(), makeConfig(), msgs, valueQueueApplication(prepared, null),
        )
        completeLive(live, prepared, projected, 1)

        assert.equal(projected.contextAwareness.managementPhaseActive, true)
        assert.equal(live.contextAwareness.managementPhaseActive, false)
    })

    it("POSITIVE CONTROL: the differ detects a persisted field the candidate would miss", () => {
        // Simulates precisely F-3's failure mode — a persisted field written by the live
        // completion and not by the settlement — so a clean result above is discriminating
        // rather than an artifact of comparing two objects that were never going to differ.
        const live = seededReset("ses_reset_ctrl")
        const msgs = messages()
        const prepared = prepareReady(live, msgs)
        const projected = projectPostInstallState(
            live, prepared, null, 1, resetEvidence(), makeConfig(), msgs, valueQueueApplication(prepared, null),
        )
        completeLive(live, prepared, projected, 1)

        live.contextAwareness.managementCycleCount = 99

        assert.deepEqual(
            persistedDiff(projected, live),
            ["session.contextAwareness.managementCycleCount", "session.contextAwareness.managementPhaseActive"],
            "a new divergence must report itself BY NAME, or the guard is decorative",
        )
    })

    it("CONTROL: without a reset the candidate settles nothing — the branch is capture-driven", () => {
        // Proves the settlement above came from `wasResetActive`, not from every projection.
        const live = seededReset("ses_reset_neg")
        const msgs = messages()
        const prepared = prepareReady(live, msgs)
        const projected = projectPostInstallState(
            live, prepared, null, 1, noEvidence(), makeConfig(), msgs, valueQueueApplication(prepared, null),
        )

        assert.equal(projected.resetActive, true, "the candidate leaves the reset untouched")
        assert.equal(projected.resetCount, 0)
        assert.equal(projected.executeCompletedPendingExit, true, "and takes the ordinary branch")
    })

    it("the candidate never clears the two containers it does not clone", () => {
        // The reason the split exists. `exitManagementPhase` clears `promotedCallIds` and
        // `manageableIdMap`; `projectPostInstallState` shallow-clones neither of them, so
        // running the FULL completion over the candidate would clear them on the LIVE session
        // before the persist that gates the mutation — erasing a grant the agent was already
        // told succeeded.
        //
        // CP-ctx-047 step 6: `manageableListSurfacedRefs` was the third container named here.
        // It is deleted with the `<manageable-outputs>` list, and `exitManagementPhase` no
        // longer clears it. COMMENT-ONLY narrowing — the two runtime assertions below already
        // covered exactly the two surviving containers and are unchanged, so this test's
        // discriminating power is untouched (pairs with the same narrowing at
        // `phase-lifecycle.ts`'s own docblock).
        const live = seededReset("ses_reset_containers")
        const msgs = messages()
        const prepared = prepareReady(live, msgs)

        projectPostInstallState(live, prepared, null, 1, resetEvidence(), makeConfig(), msgs, valueQueueApplication(prepared, null))

        assert.equal(live.promotedCallIds.has("toolu_granted"), true, "the grant survives")
        assert.equal(live.manageableIdMap.size, 1, "and so does the frozen map")
    })

    it("a persist failure installs neither the completion nor the queue", () => {
        // "Did not persist ⇒ did not apply", covering reset completion. Driven through the real
        // `runDurableMutation` with a throwing persist, mirroring `execute.ts`'s own shape.
        const live = seededReset("ses_reset_failpersist")
        const msgs = messages()
        const boom = new Error("persist failed")

        return runDurableMutation("ses_reset_failpersist", {
            prepare: () => {
                const prepared = prepareReady(live, msgs)
                return {
                    prepared,
                    projected: projectPostInstallState(
                        live, prepared, null, 1, resetEvidence(), makeConfig(), msgs, valueQueueApplication(prepared, null),
                    ),
                }
            },
            persist: async () => {
                throw boom
            },
            install: ({ prepared }) => installStagedQueue(live, prepared),
        }).then(
            () => assert.fail("the persist failure must propagate"),
            (error: unknown) => {
                assert.equal(error, boom, "the exact original error")
                assert.equal(live.resetActive, true, "the reset stays active and truthfully repairable")
                assert.equal(live.resetCount, 0, "no completion was recorded")
                assert.equal(live.allPromoted, true, "the elevation is intact")
                assert.deepEqual(live.outputAuthority.outputs.revisions, {}, "and the queue installed nothing")
                assert.equal(live.contextAwareness.managementPhaseActive, true)
            },
        )
    })
})

describe("the 1b promote-erasure window, sharpened against the REAL execute path", () => {
    /**
     * `tests/mutation-lane.test.ts` demonstrates this window with a synthetic
     * `FakeSessionState` whose install is `installSwap` — a whole-object reference swap.
     * That models the HAZARD faithfully, but it is not how the real path installs.
     *
     * Now that `execute.ts` genuinely routes through `runDurableMutation`, the window the
     * pair demonstrates is the window ML-3 actually closes — and it is closed twice over:
     * by the exclusive section (so a promote cannot land between persist and install at
     * all) AND by in-place mutation (so even a grant that did land is not a swap candidate).
     * The second test pins that mechanism, so converting install to a swap fails here.
     */
    it("a promote landing during the real persist window survives the real install", async () => {
        const live = seeded("ses_sharpen_1")
        const msgs = messages()
        let releasePersist!: () => void
        const persistGate = new Promise<void>((resolve) => (releasePersist = resolve))

        const execute = runDurableMutation("ses_sharpen_1", {
            prepare: () => {
                const prepared = prepareReady(live, msgs)
                return {
                    prepared,
                    projected: projectPostInstallState(live, prepared, null, 1, noEvidence(), makeConfig(), msgs, valueQueueApplication(prepared, null)),
                }
            },
            persist: async () => {
                await persistGate
            },
            install: ({ prepared }) => installStagedQueue(live, prepared),
        })

        await new Promise((resolve) => setImmediate(resolve))

        // The agent's promote takes the same lane, so it cannot land inside the window.
        const promote = runLocalMutation("ses_sharpen_1", () => {
            live.promotedCallIds.add("toolu_abc")
            live.cliManagementOccurredLastStep = true
            return "Promoted 1 item."
        })

        releasePersist()
        await execute
        assert.match(await promote, /Promoted 1 item/)

        assert.equal(
            live.promotedCallIds.has("toolu_abc"),
            true,
            "the grant the agent was told succeeded must still be present after the install",
        )
        assert.equal(live.cliManagementOccurredLastStep, true)
        assert.equal(buildManagementActiveView(live, msgs, ["c1"]).get("c1")?.kind, "journal-prune", "the execute's own effect is present too")
    })

    it("the real install mutates IN PLACE, so a concurrent grant is never a swap candidate", () => {
        const live = seeded("ses_sharpen_2")
        const msgs = messages()
        const identityBefore = live

        const prepared = prepareReady(live, msgs)
        // Simulate a grant landing after the candidate was prepared — i.e. exactly the
        // content a whole-object swap would discard, since the candidate predates it.
        live.promotedCallIds.add("landed-after-prepare")

        installStagedQueue(live, prepared)

        assert.equal(live, identityBefore, "install must not replace the session state object")
        assert.equal(
            live.promotedCallIds.has("landed-after-prepare"),
            true,
            "in-place install cannot erase state the candidate never knew about; a swap would",
        )
        assert.equal(buildManagementActiveView(live, msgs, ["c1"]).get("c1")?.kind, "journal-prune", "and the queue still applied")
    })
})

describe("Queue executed telemetry survives installing twice", () => {
    it("is emitted by the caller, so one execution logs exactly one entry", () => {
        const entries: string[] = []
        const capturing: any = {
            ...noopLogger,
            debug(message: string) {
                entries.push(message)
            },
        }

        const live = seeded()
        const msgs = messages()
        const prepared = prepareReady(live, msgs)

        // The real path installs TWICE — once over the throwaway projection to produce the
        // bytes it persists, once for real. An emission inside installStagedQueue would make
        // one execution look like two to any agent tracing this signature (project AGENTS.md).
        projectPostInstallState(live, prepared, null, 1, noEvidence(), makeConfig(), msgs, valueQueueApplication(prepared, null))
        const applied = installStagedQueue(live, prepared)
        logQueueExecuted(capturing, applied)

        assert.deepEqual(entries.filter((entry) => entry === "Queue executed"), [
            "Queue executed",
        ])
    })
})

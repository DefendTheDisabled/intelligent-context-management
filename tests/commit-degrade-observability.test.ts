import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState } from "../lib/state/state.js"
import { compileQueue, stageOperation } from "../lib/state/staged-queue.js"
import { withBoundEffects } from "../lib/tools/execute.js"
import { applyQueueOnOverflowPreflight, createChatMessageTransformHandler } from "../lib/hooks.js"
import { COMMIT_BOUNDARY_UNRESOLVED, COMMIT_DEGRADED_USER_WARNING } from "../lib/state/bind.js"
import type { SessionState } from "../lib/state/types.js"

/**
 * CP-038 degrade observability — audit findings F-5, F-6, F-7.
 *
 * A "degrade" is one specific outcome: the queue APPLIES but no journal records prove it, so
 * those compressions are legacy-grade and permanently not exact-undoable. Three facts about
 * it were wrong or missing, and each is a different kind of blindness:
 *
 *   · F-7 — one of the two degrade entrances (compile-invalid, inside `bindPreparedQueue`)
 *     logged its own hand-written string, so an audit or field diagnosis keyed to the
 *     single-homed constant missed it entirely.
 *   · F-6 — the constant is `logger.warn`, which begins `if (!this.enabled) return`. With
 *     `debug: false` a PERMANENT capability loss reached no one, while a TRANSIENT transport
 *     outcome (`prevention-failed` overflow) raised a user-facing warning. The severity
 *     ordering was inverted.
 *   · F-5 — nothing observed boundary resolution SUCCEEDING, so "resolution works in
 *     production" and "resolution never works and every commit degrades silently" produced
 *     identical evidence. Every fixture supplies the authoring part, so the suite alone
 *     cannot discriminate them; a log line at success is what makes the field reading
 *     possible.
 *
 * The discriminating assertion throughout is `manage.revisions`. "The queue applied" is
 * equally true on the degrade path — it applies and commits nothing — so it cannot tell a
 * bound commit from an unbound one. Only `installBoundCommit` writes `manage.revisions`, and
 * only when `bound` is non-null.
 */

function capturingLogger() {
    const warnings: Array<{ message: string; fields: any }> = []
    const debugs: Array<{ message: string; fields: any }> = []
    const logger: any = {
        info() {},
        error() {},
        debug(message: string, fields: any) {
            debugs.push({ message, fields })
        },
        warn(message: string, fields: any) {
            warnings.push({ message, fields })
        },
        // The production `Logger` exposes this and the transform tail calls it; a fixture
        // logger without it throws AFTER the drain, which would leave these cases asserting
        // against a transform that never finished.
        async saveContext() {},
        forSession() {
            return logger
        },
    }
    return { logger, warnings, debugs }
}

/**
 * Production-shaped, deliberately.
 *
 * The overflow-preflight cases below read only `contextAwareness`, so a lean config would
 * satisfy them — but the transform-handler case runs the whole tail, and
 * `insertMessageIdContext` reads `config.tools.compress.permission` unconditionally. A
 * fixture thin enough to pass one path and throw on another is unfaithful to production in
 * exactly the way that makes a test prove something other than what it claims, so the shape
 * is widened once here rather than patched at the one call site that noticed.
 */
function makeConfig(): any {
    return {
        compactionAuto: false,
        contextAwareness: {
            enabled: true,
            overflowProtection: { enabled: true },
            hardFloor: { enabled: true, retentionPct: 0.5 },
            stepProtection: 0,
        },
        tools: {
            settings: { protectedTools: ["task"] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: ["task"] },
            prune: { permission: "allow" },
        },
    }
}

const AUTHORED_KEY = {
    messageOrdinal: 1,
    messageCreatedAt: 200,
    messageId: "a1",
    partIndex: 1,
    partId: "prt_cmp",
    callId: "call_cmp",
}

/** Newest message's parts all carry ids, so CB-4's tail sequence is provable. */
function messagesWithProvableTail(): any[] {
    return [
        {
            // sessionID/agent/model are FIXTURE FAITHFULNESS (CP-040 DR-1): the turn selector
            // now asks `isIcmTurnBoundaryMessage`, which requires all three. Without them this
            // message is not selected and the tail sequence has no base.
            info: {
                id: "u1",
                sessionID: "ses_cdo",
                role: "user",
                agent: "build",
                time: { created: 100 },
                model: { providerID: "anthropic", modelID: "claude-opus-5" },
            },
            parts: [{ type: "text", text: "go" }],
        },
        {
            info: {
                id: "a1",
                role: "assistant",
                time: { created: 200 },
                tokens: { input: 900, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
            },
            parts: [
                { type: "step-finish", id: "sf1" },
                {
                    type: "tool",
                    id: "prt_cmp",
                    tool: "compress",
                    callID: "call_cmp",
                    state: { status: "completed", output: "ok" },
                },
            ],
        },
    ]
}

/**
 * A staged compress, with or without its §2.14 authored key.
 *
 * The key is the whole discriminator: `compileQueue` is INVALID when any staged op lacks
 * one, and an invalid compile makes `bindPreparedQueue` return null — so the same fixture
 * routes through bind or through the compile-invalid degrade depending on this one field.
 */
function seededWithCompress(withAuthoredKey: boolean): SessionState {
    const state = createSessionState()
    state.sessionId = "ses_degrade"
    state.modelContextLimit = 200_000
    state.contextAwareness.lastTokenCount = 50_000
    stageOperation(state, {
        tool: "compress",
        plannedDelta: 400,
        origins: new Map(),
        ...(withAuthoredKey ? { authoredKey: AUTHORED_KEY } : {}),
        anchorMessageId: "u1",
        expandedSummary: "SUMMARY BODY",
        consumedBlockIds: [],
        manageableToolIds: [],
        manageableMessageIds: ["u1"],
        preserveCallIds: [],
        newSummaryTokens: 20,
        liveRemoved: 420,
    } as any)
    return state
}

describe("F-7: the compile-invalid entrance carries the single-homed degrade signature", () => {
    it("a queue that does not compile applies WITHOUT records, under the shared signature", () => {
        const state = seededWithCompress(false)
        const { logger, warnings } = capturingLogger()

        const applied = applyQueueOnOverflowPreflight(
            state,
            makeConfig(),
            logger,
            messagesWithProvableTail(),
        )

        // It is a DEGRADE, not a decline: the queue really did apply.
        assert.notEqual(applied, null, "the queue applied")
        assert.equal(state.stagedOps.length, 0, "and was consumed")
        assert.equal(
            Object.keys(state.manage.revisions ?? {}).length,
            0,
            "but nothing bound — no output revisions were committed",
        )

        const signature = warnings.filter((w) => w.message === COMMIT_BOUNDARY_UNRESOLVED)
        assert.equal(signature.length, 1, "the constant, not a second hand-written string")
        assert.equal(signature[0].fields.disposition, "applied-without-records")
        assert.equal(signature[0].fields.path, "overflow-preflight")
        assert.ok(
            Array.isArray(signature[0].fields.errors) && signature[0].fields.errors.length > 0,
            "the compile errors travel with it, so the reason is diagnosable",
        )
    })

    it("POSITIVE CONTROL: the same fixture WITH its authored key binds and never degrades", () => {
        // Without this, the test above could pass on a build where the preflight declines for
        // an unrelated reason — the signature would look like a degrade that never happened.
        const state = seededWithCompress(true)
        const { logger, warnings } = capturingLogger()

        const applied = applyQueueOnOverflowPreflight(
            state,
            makeConfig(),
            logger,
            messagesWithProvableTail(),
        )

        assert.notEqual(applied, null, "the queue applied")
        assert.equal(
            warnings.filter((w) => w.message === COMMIT_BOUNDARY_UNRESOLVED).length,
            0,
            "no degrade signature on the bound path",
        )
        assert.equal(state.compressJournal.length, 1, "an exact record was committed")
        assert.equal(state.compressJournal[0].kind, "exact-compress")
    })
})

describe("F-6: a degrade reaches the operator; a CB-4 decline does not", () => {
    it("a degraded commit queues exactly one operator warning", () => {
        const state = seededWithCompress(false)
        assert.equal(state.pendingDegradeWarnings, 0, "precondition")
        const { logger } = capturingLogger()

        applyQueueOnOverflowPreflight(state, makeConfig(), logger, messagesWithProvableTail())

        assert.equal(state.pendingDegradeWarnings, 1)
    })

    it("NEGATIVE CONTROL: an unprovable CB-4 tail logs the SAME signature and warns no one", () => {
        // The discriminating pair, on one signature. RULING 1 reverted CB-4 to
        // retain-and-withhold, so this site applies NOTHING — there is no capability loss for
        // an operator warning to report, and raising one would be a false positive. The
        // signature still fires, because the boundary genuinely was unresolved; only the
        // `disposition` field and the operator channel differ.
        const state = seededWithCompress(true)
        const { logger, warnings } = capturingLogger()
        const msgs = messagesWithProvableTail()
        msgs[1].parts.push({ type: "text", text: "no id here" })

        const applied = applyQueueOnOverflowPreflight(state, makeConfig(), logger, msgs)

        assert.equal(applied, null, "nothing applied")
        assert.equal(state.stagedOps.length, 1, "the queue is retained whole")
        const signature = warnings.filter((w) => w.message === COMMIT_BOUNDARY_UNRESOLVED)
        assert.equal(signature.length, 1, "it still says why it declined")
        assert.equal(signature[0].fields.disposition, "retained-and-withheld")
        assert.equal(state.pendingDegradeWarnings, 0, "and raises NO operator warning")
    })
})

describe("F-6: the transform drains pending degrades into the operator channel", () => {
    function transformFixture(pending: number) {
        const state = createSessionState()
        state.sessionId = "ses_drain"
        state.contextAwareness.activated = true
        state.modelContextLimit = 1_000_000
        state.contextAwareness.usableCapacity = 1_000_000
        state.contextAwareness.lastTokenCount = 100_000
        state.pendingDegradeWarnings = pending

        const prompts: any[] = []
        const client: any = {
            session: {
                prompt: async (payload: any) => {
                    prompts.push(payload)
                },
            },
        }
        const handler = createChatMessageTransformHandler(
            client,
            new Map([["ses_drain", state]]),
            capturingLogger().logger,
            makeConfig(),
        )
        const transcript: any[] = [
            {
                info: {
                    id: "u1",
                    sessionID: "ses_drain",
                    role: "user",
                    time: { created: 100 },
                    // CP-040 DR-1 fixture faithfulness. The flat providerID/modelID below are
                    // NOT the stored shape — OpenCode nests them under `info.model`, and
                    // `isIcmTurnBoundaryMessage` reads them there alongside `agent`. Kept as
                    // well as, not instead of, because nothing here asserts their absence.
                    agent: "build",
                    model: { providerID: "anthropic", modelID: "claude" },
                    providerID: "anthropic",
                    modelID: "claude",
                },
                parts: [{ type: "text", text: "go" }],
            },
        ]
        return { state, prompts, run: () => handler({}, { messages: transcript }) }
    }

    const degradeText = (prompts: any[]): any[] =>
        prompts.filter((p) =>
            JSON.stringify(p ?? "").includes("applied without exact journal records"),
        )

    it("drains N events to ONE warning and resets the counter", async () => {
        // One warning however many events: the consequence is a session-level property,
        // identical every time, so repeating it would add noise and no information.
        const { state, prompts, run } = transformFixture(2)
        await run()
        assert.equal(degradeText(prompts).length, 1)
        assert.equal(state.pendingDegradeWarnings, 0, "drained, so it does not repeat next step")
        assert.ok(
            COMMIT_DEGRADED_USER_WARNING.includes("not exact-undoable"),
            "the text states the consequence the operator can act on",
        )
    })

    it("NEGATIVE CONTROL: with nothing pending, no warning is emitted", async () => {
        const { prompts, run } = transformFixture(0)
        await run()
        assert.equal(degradeText(prompts).length, 0)
    })
})

/**
 * F-25 — a degraded execute must not over-report its savings.
 *
 * §6.2: a target swallowed by a compress in the SAME queue and not explicitly preserved is
 * `subsumed`, and subsumed carries ZERO credit — the output leaves with its parent, so
 * counting it as well counts the same tokens twice. The bound path honours that through
 * `finalSignedDelta`. The degrade path returned `candidate.totalDelta`, which sums every op
 * unconditionally, so a degraded execute containing a prune swallowed by a compress
 * over-reported — in the surface the agent reads.
 */
describe("F-25: the degraded total excludes subsumed intents, as the bound total does", () => {
    const CURRENCY: any = {
        ordinaryCounterId: "c",
        reading: { messageId: "a1", stepPartId: "sf1", createdAt: 200 },
        overflowCounterId: "o",
        provider: "p",
        model: "m",
        tokenizer: "t",
    }

    /** A prune whose target a compress in the same queue swallows. */
    function swallowedPair(preserved: boolean): any[] {
        return [
            {
                seq: 1,
                tool: "prune",
                callIDs: ["call_x"],
                plannedDelta: 100,
                origins: new Map(),
                authoredKey: { ...AUTHORED_KEY, partIndex: 0, partId: "p0", callId: "call_x" },
            },
            {
                seq: 2,
                tool: "compress",
                plannedDelta: 900,
                origins: new Map(),
                authoredKey: AUTHORED_KEY,
                anchorMessageId: "u1",
                expandedSummary: "S",
                consumedBlockIds: [],
                manageableToolIds: ["call_x"],
                manageableMessageIds: ["u1"],
                preserveCallIds: preserved ? ["call_x"] : [],
                newSummaryTokens: 20,
                liveRemoved: 920,
            },
        ]
    }

    const appliedWith = (total: number): any => ({
        opCount: 2,
        totalDelta: total,
        preAnchorDelta: 0,
        postAnchorDelta: total,
        perOpSummaries: [],
    })

    it("drops the swallowed prune's delta, matching what the bound path would report", () => {
        const ops = swallowedPair(false)
        const degraded = withBoundEffects(appliedWith(1000), null, ops)

        // The authoritative number is the compiler's, so the claim is parity rather than a
        // second hand-computed constant that could drift from it.
        const compiled: any = compileQueue([], new Map(), ops, CURRENCY)
        assert.equal(compiled.valid, true, "precondition: the fixture compiles")
        assert.equal(compiled.plan.ordinaryEffects.finalSignedDelta, 900)
        assert.equal(degraded.totalDelta, 900, "the degrade path now agrees with the bound path")
    })

    it("POSITIVE CONTROL: an explicitly PRESERVED target still counts, on both paths", () => {
        // Without this the test above could pass by subtracting unconditionally — which would
        // under-report a preserved target instead of over-reporting a subsumed one.
        const ops = swallowedPair(true)
        const degraded = withBoundEffects(appliedWith(1000), null, ops)

        const compiled: any = compileQueue([], new Map(), ops, CURRENCY)
        assert.equal(compiled.plan.ordinaryEffects.finalSignedDelta, 1000)
        assert.equal(degraded.totalDelta, 1000)
    })

    it("leaves a queue with nothing subsumed exactly as it was", () => {
        const ops = swallowedPair(false).slice(1)
        assert.equal(withBoundEffects(appliedWith(900), null, ops).totalDelta, 900)
    })
})

describe("F-5: successful boundary resolution is observable", () => {
    it("the bound path emits the resolution observation with its op counts", () => {
        const state = seededWithCompress(true)
        const { logger, debugs } = capturingLogger()

        applyQueueOnOverflowPreflight(state, makeConfig(), logger, messagesWithProvableTail())

        const bound = debugs.filter((d) => d.message === "Commit boundary bound")
        assert.equal(bound.length, 1)
        assert.equal(bound[0].fields.path, "overflow-preflight")
        assert.equal(bound[0].fields.boundaryKind, "request-tail")
        // The counts are the reading that matters: `keyedOps < opCount` would mean compile is
        // about to fail closed, which is the silent-permanent-degrade world F-5 exists to
        // make visible.
        assert.equal(bound[0].fields.opCount, 1)
        assert.equal(bound[0].fields.keyedOps, 1)
    })

    it("NEGATIVE CONTROL: the degrading path emits no resolution observation", () => {
        const state = seededWithCompress(false)
        const { logger, debugs } = capturingLogger()

        applyQueueOnOverflowPreflight(state, makeConfig(), logger, messagesWithProvableTail())

        assert.equal(debugs.filter((d) => d.message === "Commit boundary bound").length, 0)
    })
})

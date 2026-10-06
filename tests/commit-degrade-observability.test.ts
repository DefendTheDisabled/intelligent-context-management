import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import {
    createTestSessionState as createSessionState,
    TEST_ORDINARY_EPOCH,
    TEST_ORDINARY_READING,
    establishTestAcceptedReading,
} from "./ordinary-epoch-fixture.js"
import {
    compileQueue,
    PreserveApplicationError,
    stageOperation,
} from "../lib/state/staged-queue.js"
import { applyOverflowProtection, projectOverflow } from "../lib/messages/overflow-protection.js"
import { withBoundEffects } from "../lib/tools/execute.js"
import { applyQueueOnOverflowPreflight, createChatMessageTransformHandler } from "../lib/hooks.js"
import { COMMIT_BOUNDARY_UNRESOLVED, COMMIT_DEGRADED_USER_WARNING } from "../lib/state/bind.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"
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
 *
 * CP-040 lane 4a-close — the base is now `deepCloneConfig(defaultConfig)` instead of a
 * hand-listed literal, because the hand-listed literal proved this docblock's own point against
 * it TWICE in one sitting. Making the F-6 transcript a turn boundary (DR-1 fixture faithfulness)
 * drove the transform down the whole tail for the first time, and it threw at
 * `resolveEnrolledContextAwarenessPolicy` reading `contextAwareness.thresholds.advisory`; adding
 * just that moved the throw to `resolveManagementCapabilities` reading
 * `hostPermissions.agentToolPermissions`. Two different sections, one cause — a fixture that
 * enumerates production's shape by hand falls behind it, one reached path at a time.
 *
 * Neither unguarded read is a lib defect, and that was established before this fixture was
 * touched rather than assumed. `thresholds`/`accumulationInterval` are declared non-optional on
 * `ContextAwarenessConfig` (`config.ts:121-122`), and `getConfig` has ONE return: it starts from
 * `deepCloneConfig(defaultConfig)`, reassigns only through `mergeContextAwareness` — which
 * rebuilds all three threshold keys and both intervals field-by-field with `?? base`
 * (`config.ts:2055-2072`) — and its parse-error and missing-file paths never reassign at all.
 * `hostPermissions` is carried through every merge block and then assigned unconditionally at
 * `config.ts:2451`. The neighbouring `agentOverrides`/`agentModes`/`modelModes` ARE guarded in
 * that resolver precisely because they are untrusted dynamic JSONC maps (`config.ts:2039`); a
 * fixed struct the loader totalizes is a different case, so the asymmetry is principled.
 *
 * Cloned per call, so a mutating test cannot corrupt the real defaults for the rest of the
 * process. Everything assigned below is what these cases are tuned against and is unchanged in
 * value, except that overflow retains its complete numeric defaults. The former enabled-only
 * object produced NaN thresholds and made preflight tests enter without proving pressure.
 * Pressure fixtures now establish a real finite threshold crossing. The tool settings are assigned
 * ONTO the production objects rather than replacing them, so `tools` keeps its full shape too.
 */
function makeConfig(): any {
    const config: any = deepCloneConfig(defaultConfig)
    config.compactionAuto = false

    config.contextAwareness.enabled = true
    config.contextAwareness.overflowProtection.enabled = true
    config.contextAwareness.hardFloor = { enabled: true, retentionPct: 0.5 }
    config.contextAwareness.stepProtection = 0

    config.tools.settings.protectedTools = ["task"]
    config.tools.distill.permission = "allow"
    config.tools.distill.showDistillation = false
    config.tools.compress.permission = "ask"
    config.tools.compress.showCompression = false
    config.tools.compress.protectedTools = ["task"]
    config.tools.prune.permission = "allow"

    return config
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
                providerID: TEST_ORDINARY_READING.providerId,
                modelID: TEST_ORDINARY_READING.modelId,
                time: { created: 200 },
                tokens: { input: 198_900, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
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
 * This compress is always visible and record-producing, so its key is the whole discriminator:
 * `compileQueue` is INVALID when that counted operation lacks one, and an invalid compile makes
 * `bindPreparedQueue` return null. The fixture therefore routes through bind or through the
 * compile-invalid degrade depending on this one field; its behavior is unchanged.
 */
function seededWithCompress(withAuthoredKey: boolean): SessionState {
    const state = createSessionState()
    state.sessionId = "ses_degrade"
    state.modelContextLimit = 200_000
    state.contextAwareness.lastTokenCount = 199_000
    establishTestAcceptedReading(state, messagesWithProvableTail()[1])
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
        outputAuthorityEvidence: { messagePreserveIds: [], externalBases: [] },
        newSummaryTokens: 20,
        liveRemoved: 420,
    } as any)
    return state
}

describe("F-7: the compile-invalid entrance carries the single-homed degrade signature", () => {
    it("CP-ctx-054 A-T12: stale preserve retains the queue and actual withholding recovers capacity", () => {
        const state = seededWithCompress(true)
        state.contextAwareness.managementPhaseActive = true
        state.contextAwareness.lastTokenCount = 190_000
        const op = state.stagedOps[0]
        assert.ok(op.tool === "compress")
        op.preserveCallIds = ["call-preserved"]
        op.outputAuthorityEvidence = { messagePreserveIds: [], externalBases: [] }
        // CP-ctx-061 BLOCK 23 — the SUBMITTED REF travels with the operation, not through the body
        // map. Compress no longer resolves `preserve` through `manageableIdMap`, so for the whole
        // population this CP makes preservable there is no map entry to reverse-scan; seeding one
        // here would prove the address survives by a route production can no longer rely on.
        op.preserveRefLabels = [{ ref: "preserved-ref", callID: "call-preserved" }]
        const raw = messagesWithProvableTail()
        raw[1].info.tokens.input = 189_900 // same accepted 190K basis as the seeded count
        const preserved = {
            type: "tool",
            id: "prt_preserved",
            tool: "read",
            callID: "call-preserved",
            state: {
                status: "completed",
                input: {},
                output: "preserve me",
                time: { start: 0, end: 1 },
            },
        }
        raw[1].parts.push(preserved)
        raw[1].parts.push({
            type: "tool",
            id: "prt_recovery",
            tool: "read",
            callID: "call-recovery",
            state: {
                status: "completed",
                input: {},
                output: "recoverable content ".repeat(30_000),
                time: { start: 0, end: 1 },
            },
        })
        // The preserve was resolvable in the staged snapshot; only its target disappears.
        assert.equal(
            buildRawMessageIndex(raw).toolsByCallId.get("call-preserved")?.parentMessageId,
            "a1",
        )
        raw[1].parts = raw[1].parts.filter((part: any) => part !== preserved)
        const config = makeConfig()
        const { logger, warnings } = capturingLogger()
        const projected = projectOverflow(state, config, raw, new Set())
        assert.ok(
            projected && projected.projected > projected.triggerThreshold,
            "the transport gate must fire",
        )
        const before = structuredClone({
            records: state.outputAuthority.records,
            revisions: state.outputAuthority.outputs.revisions,
            block: state.outputAuthority.nextCompressBlockId,
        })
        const queue = structuredClone(state.stagedOps)
        assert.equal(applyQueueOnOverflowPreflight(state, config, logger, raw, new Set()), null)
        assert.deepEqual(state.stagedOps, queue)
        assert.deepEqual(
            {
                records: state.outputAuthority.records,
                revisions: state.outputAuthority.outputs.revisions,
                block: state.outputAuthority.nextCompressBlockId,
            },
            before,
        )
        assert.equal(state.turnHasUnresolvedManagementRetry, true)
        assert.equal(state.contextAwareness.managementPhaseActive, true)
        assert.equal(state.persistPending, true)
        const failure = warnings.find(
            (entry) =>
                entry.message ===
                "Overflow queue auto-apply failed — withholding instead; queue retained",
        )
        assert.ok(failure?.fields.error instanceof PreserveApplicationError)
        assert.match(failure.fields.error.message, /preserve target preserved-ref/)
        assert.equal(state.pendingDegradeWarnings, 0, "refusal is not a degraded apply")

        // Same fallback sequence as the transform, not a log-only claim of recovery.
        const recovery = applyOverflowProtection(state, logger, config, raw, new Set())
        assert.equal(recovery.triggered, true)
        assert.ok(recovery.withheldCount > 0)
        assert.ok(state.overflowWithheldCallIds.has("call-recovery"))
        assert.ok(recovery.projectedAfter < recovery.projectedBefore)
        assert.ok(
            recovery.projectedAfter <= recovery.effectiveBoundary,
            "synthetic request is sendable under the actual projection",
        )
        assert.deepEqual(state.stagedOps, queue, "withholding does not consume the rejected plan")
    })

    it("a queue that does not compile applies WITHOUT records, under the shared signature", () => {
        const state = seededWithCompress(false)
        const { logger, warnings } = capturingLogger()

        const applied = applyQueueOnOverflowPreflight(
            state,
            makeConfig(),
            logger,
            messagesWithProvableTail(),
            new Set<string>(),
        )

        // It is a DEGRADE, not a decline: the queue really did apply.
        assert.notEqual(applied, null, "the queue applied")
        assert.equal(state.stagedOps.length, 0, "and was consumed")
        assert.equal(
            Object.keys(state.outputAuthority.outputs.revisions).length,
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
            new Set<string>(),
        )

        assert.notEqual(applied, null, "the queue applied")
        assert.equal(
            warnings.filter((w) => w.message === COMMIT_BOUNDARY_UNRESOLVED).length,
            0,
            "no degrade signature on the bound path",
        )
        assert.equal(state.outputAuthority.records.length, 1, "an exact record was committed")
        assert.equal(state.outputAuthority.records[0].kind, "exact-compress")
    })
})

describe("F-6: a degrade reaches the operator; a CB-4 decline does not", () => {
    it("a degraded commit queues exactly one operator warning", () => {
        const state = seededWithCompress(false)
        assert.equal(state.pendingDegradeWarnings, 0, "precondition")
        const { logger } = capturingLogger()

        applyQueueOnOverflowPreflight(
            state,
            makeConfig(),
            logger,
            messagesWithProvableTail(),
            new Set<string>(),
        )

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

        const applied = applyQueueOnOverflowPreflight(
            state,
            makeConfig(),
            logger,
            msgs,
            new Set<string>(),
        )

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
                    // CP-040 DR-1 fixture faithfulness: the turn selector now asks
                    // `isIcmTurnBoundaryMessage`, which requires sessionID + agent + a NESTED
                    // model. Without them this message is not a turn boundary, the transform
                    // short-circuits, and the drain these cases assert never runs.
                    //
                    // A duplicate FLAT providerID/modelID pair was carried here briefly and is
                    // now dropped: OpenCode nests them on a user message, and nothing on the
                    // user path reads the flat form — the only flat reads in `lib/` are
                    // `sync.ts:657-658`, on ASSISTANT info, where the flat shape is real.
                    agent: "build",
                    model: { providerID: "anthropic", modelID: "claude" },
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
        ordinaryCounterEpoch: TEST_ORDINARY_EPOCH,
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
                counterEpoch: TEST_ORDINARY_EPOCH,
                tool: "prune",
                callIDs: ["call_x"],
                plannedDelta: 100,
                origins: new Map(),
                authoredKey: { ...AUTHORED_KEY, partIndex: 0, partId: "p0", callId: "call_x" },
            },
            {
                seq: 2,
                counterEpoch: TEST_ORDINARY_EPOCH,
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

    /**
     * CP-ctx-058 §5.3 step 4 — `withBoundEffects` now takes the APPLIED RECORD rather than
     * `(bound, ops)`. A record that is not `bound-real` selects the identity branch, which is the
     * same branch `bound === null` used to select, so every duty below is unchanged.
     */
    const degradedRecord = (total: number): any => ({
        representation: "staged-placeholder",
        totalDelta: total,
        preAnchorDelta: 0,
        postAnchorDelta: total,
        legacyTotalDelta: total,
        legacyPreAnchorDelta: 0,
        legacyPostAnchorDelta: total,
        credit: 0,
        perIntentSummaryAfter: new Map(),
        // Kept PRODUCTION-SHAPED even though this literal is `any`. The escape hatch is why the
        // field's absence did not fail typecheck here, and an absent map would throw in the line
        // -item builder the moment this fixture grew a compress row — a defect the current early
        // return happens to hide rather than prevent (technique 11: a fixture literal for a field
        // another module computes is a premise, and premises are asserted, not assumed).
        perIntentSiblingDelta: new Map(),
    })

    it("no longer corrects at this seam — the candidate arrives already reconciled", () => {
        // Gate C re-audit 4 MOVED THIS CORRECTION UPSTREAM, and the move is the finding rather
        // than a refactor. F-25 subtracted the swallowed prune here because the candidate summed
        // every operation unconditionally. That was a late compensating subtraction in a separate
        // arithmetic home, and it reached `totalDelta`/`legacyTotalDelta` ONLY — so the candidate's
        // anchor partitions and its credit still carried the covered operation. Overflow consumed
        // those unreduced V2 deltas (99,371 against a correct 99,483) and the degraded install
        // persisted 629 credit where 517 was owed.
        //
        // `computeQueueApplication` now derives every candidate quantity from
        // `countedContributions`, so by the time a real `applied` reaches this function the
        // swallowed prune is already excluded. Correcting again here would double-subtract.
        // `appliedWith` is a HAND-BUILT total that the producer no longer emits, so what this
        // asserts is the seam's new contract: identity.
        const ops = swallowedPair(false)
        const degraded = withBoundEffects(appliedWith(1000), degradedRecord(1000))
        assert.equal(degraded.totalDelta, 1000, "the seam is identity; it subtracts nothing")

        // The parity invariant itself is unchanged and still asserted against the compiler, which
        // remains the authoritative number. End-to-end parity across explicit-bound,
        // explicit-degraded and overflow auto-apply is pinned by `gatec5-per-target-subsumption`.
        const compiled: any = compileQueue([], new Map(), ops, CURRENCY)
        assert.equal(compiled.valid, true, "precondition: the fixture compiles")
        assert.equal(compiled.plan.ordinaryEffects.finalSignedDelta, 900)
    })

    it("POSITIVE CONTROL: an explicitly PRESERVED target still counts, on both paths", () => {
        // Without this the test above could pass by subtracting unconditionally — which would
        // under-report a preserved target instead of over-reporting a subsumed one.
        const ops = swallowedPair(true)
        const degraded = withBoundEffects(appliedWith(1000), degradedRecord(1000))

        const compiled: any = compileQueue([], new Map(), ops, CURRENCY)
        assert.equal(compiled.plan.ordinaryEffects.finalSignedDelta, 1000)
        assert.equal(degraded.totalDelta, 1000)
    })

    it("the identity branch reports the INSTALL's numbers, not the record's", () => {
        // SUPERSEDED DUTY, named per gate 2. This case used to be "leaves a queue with nothing
        // subsumed exactly as it was", varying `ops` to show the seam ignored queue shape. `ops`
        // no longer reaches this function at all — CP-ctx-058 §5.3 step 4 replaced `(bound, ops)`
        // with the applied record — so that variation could only have produced a third copy of
        // the two identity assertions above, which a mutation could not tell apart.
        //
        // What replaces it discriminates something the other two cannot. Tests 1 and 2 pass a
        // record whose totals EQUAL `applied`'s, so a mutation making the identity branch
        // substitute from the record would leave both green. Here the two disagree deliberately:
        // only a genuine fall-through returns 900.
        assert.equal(
            withBoundEffects(appliedWith(900), degradedRecord(12_345)).totalDelta,
            900,
            "a non-bound-real record must not have its totals substituted",
        )
    })
})

describe("F-5: successful boundary resolution is observable", () => {
    it("the bound path emits the resolution observation with its op counts", () => {
        const state = seededWithCompress(true)
        const { logger, debugs } = capturingLogger()

        applyQueueOnOverflowPreflight(
            state,
            makeConfig(),
            logger,
            messagesWithProvableTail(),
            new Set<string>(),
        )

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

        applyQueueOnOverflowPreflight(
            state,
            makeConfig(),
            logger,
            messagesWithProvableTail(),
            new Set<string>(),
        )

        assert.equal(debugs.filter((d) => d.message === "Commit boundary bound").length, 0)
    })
})

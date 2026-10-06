import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, posix } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"
import { createOrdinaryBodyCounter } from "../lib/accounting/ordinary-body-counter.js"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import { MODEL_REGISTRATIONS, routeKey } from "../lib/accounting/model-registrations.js"
import { CLAUDE_UTOK_V5_OPUS_DESCRIPTOR } from "../lib/accounting/claude-utok-all-family.js"
import { createSessionState, resetSessionState, restoreFromPersistence } from "../lib/state/state.js"
import {
    activeOrdinaryCounter,
    countBody,
    selectedBodyCounter,
} from "../lib/state/ordinary-accounting.js"
import {
    buildOrdinaryCounterEpoch,
    LEGACY_BODY_PROFILE_ID,
    parseOrdinaryCounterEpoch,
} from "../lib/state/ordinary-counter-epoch.js"
import {
    createReadingProvenanceHandler,
    observeReadingCurrency,
} from "../lib/state/reading-provenance.js"
import { prepareOrdinaryDependencies } from "../lib/state/ordinary-accounting.js"
import { selectProviderReading, computeReconciliation } from "../lib/messages/sync.js"
import { setContextCount } from "../lib/state/context-count.js"
import {
    armPostManagementBaseline,
    estimatePostAnchorGrowth,
} from "../lib/state/post-management-baseline.js"
import { resetOnCompaction } from "../lib/state/utils.js"
import {
    compileQueue,
    prepareDegradedCommitCandidate,
    prepareStagedQueue,
    stageOperation,
    valueQueueApplication,
} from "../lib/state/staged-queue.js"
import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import { bindCommitCandidate } from "../lib/state/bind.js"
import { projectPostInstallState } from "../lib/tools/execute.js"
import { capturePreApplyEvidence } from "../lib/state/reset-eligibility.js"
import { applyQueueOnOverflowPreflight, preflightOverflowAccounting, updateContextUsage } from "../lib/hooks.js"
import { handleSweepCommand } from "../lib/commands/sweep.js"
import { estimateTokensBatch } from "../lib/token-utils.js"
import { asyncRegionKey, classifyAsyncCallbacks } from "../lib/messages/async-task-return.js"
import { applyOverflowProtection, projectOverflow } from "../lib/messages/overflow-protection.js"
import { addCompressedBlockHeader } from "../lib/tools/compress-utils.js"
import { calculateToolTokenReductions } from "../lib/token-utils.js"
import {
    loadAllSessionStats,
    getSessionFilePath,
    savePersistedSessionState,
    snapshotPersistedSessionState,
} from "../lib/state/persistence.js"
import { serializeCandidateV7 } from "../lib/state/output-authority-transaction-candidate.js"
import { historicalV6Snapshot } from "./output-authority-fixtures.js"
import { hostSessionClient } from "./host-session-fixture.js"
import { establishTestAcceptedReading } from "./ordinary-epoch-fixture.js"
import type {
    ActiveRepresentationTable,
    AuthoredMutationKey,
    CommitBoundary,
    SessionState,
    StagedOperationDraft,
    UnboundComposedQueuePlan,
    WithParts,
} from "../lib/state/types.js"

const IDENTITY = {
    providerId: "anthropic",
    modelId: "opus-alias",
    apiModelId: "claude-opus-5",
}
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const PRE_C_COMMIT = "e1f8797754b2cfbd13ac1fc4f95f41691e112c66"
const noopLogger: any = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    forSession() {
        return this
    },
}

function selectedCounter(
    primitive: (text: string) => number = (text) =>
        LEGACY_BODY_COUNTER.count(text) + (text.includes("PERTURB") ? 7 : 0),
) {
    return createOrdinaryBodyCounter(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR, primitive)
}

async function registry(
    primitive?: (text: string) => number,
    registrations = MODEL_REGISTRATIONS,
) {
    const selected = selectedCounter(primitive)
    return {
        selected,
        registry: await createOrdinaryCounterRegistry({
            legacyCounter: LEGACY_BODY_COUNTER,
            logger: noopLogger,
            registrations,
            selectedCounterLoader: async () => selected,
            selectedCounterProfileId: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
        }),
    }
}

function assistant(
    state: SessionState,
    id: string,
    created: number,
    total = 80_000,
    model = IDENTITY,
): WithParts {
    return {
        info: {
            id,
            sessionID: state.sessionId!,
            role: "assistant",
            providerID: model.providerId,
            modelID: model.modelId,
            time: { created },
            tokens: {
                input: total - 100,
                output: 100,
                reasoning: 11,
                cache: { read: 0, write: 0 },
            },
        },
        parts: [{ type: "step-finish", id: `${id}-finish` }],
    } as unknown as WithParts
}

function acceptedState(counters: Awaited<ReturnType<typeof registry>>["registry"]): SessionState {
    const state = createSessionState(counters)
    state.sessionId = `ses_c_${Math.random().toString(36).slice(2)}`
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    const reading = assistant(state, "a1", 100)
    const counter = counters.resolvePreferred(IDENTITY)
    state.ordinaryCounterEpoch = buildOrdinaryCounterEpoch(IDENTITY, counter)
    state.ordinaryReadingIdentity = IDENTITY
    state.acceptedReadingBinding = {
        sessionId: state.sessionId,
        reading: { messageId: "a1", stepFinishPartId: "a1-finish", timeCreated: 100 },
        identity: IDENTITY,
    }
    setContextCount(state, {
        count: 80_000,
        usagePct: 8,
        provenance: "measured",
        basis: { kind: "establish" },
    })
    assert.equal(selectProviderReading([reading])?.info.id, "a1")
    return state
}

function key(partIndex: number, suffix: string): AuthoredMutationKey {
    return {
        messageOrdinal: 2,
        messageCreatedAt: 300,
        messageId: "m2",
        partIndex,
        partId: `stage-${suffix}`,
        callId: `stage-call-${suffix}`,
    }
}

function queueMessages(state: SessionState): WithParts[] {
    const output = (id: string, callID: string) => ({
        type: "tool",
        id,
        tool: "read",
        callID,
        state: { status: "completed", input: {}, output: "body", time: { start: 1, end: 2 } },
    })
    return [
        {
            info: { id: "m0", sessionID: state.sessionId, role: "assistant", time: { created: 100 } },
            parts: [output("out-a", "a"), output("out-b", "b")],
        },
        {
            info: {
                id: "m1",
                sessionID: state.sessionId,
                role: "assistant",
                providerID: IDENTITY.providerId,
                modelID: IDENTITY.modelId,
                time: { created: 200 },
                tokens: { input: 99, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
            },
            parts: [{ type: "step-finish", id: "m1-finish" }],
        },
        {
            info: { id: "m2", sessionID: state.sessionId, role: "assistant", time: { created: 300 } },
            parts: [
                { ...output("stage-compress", "stage-call-compress"), tool: "compress" },
                { ...output("stage-distill", "stage-call-distill"), tool: "extract-distill" },
                { ...output("stage-prune", "stage-call-prune"), tool: "prune" },
                { ...output("execute", "execute-call"), tool: "execute-management" },
            ],
        },
    ] as unknown as WithParts[]
}

function currency(state: SessionState) {
    return {
        ordinaryCounterId: "icm-estimate",
        ordinaryCounterEpoch: state.ordinaryCounterEpoch!,
        reading: { messageId: "m1", stepFinishPartId: "m1-finish", timeCreated: 200 },
        overflowCounterId: "overflow-test",
        provider: "anthropic",
        model: "claude-opus-5",
        tokenizer: "claude2",
    }
}

function bindOneCompress(state: SessionState, body: string) {
    const messages = queueMessages(state)
    const counter = selectedBodyCounter(state)
    const placeholder = addCompressedBlockHeader(999999, body)
    const summary = countBody(counter, placeholder)
    stageOperation(state, {
        tool: "compress",
        plannedDelta: 0,
        origins: new Map(),
        authoredKey: key(0, "compress"),
        anchorMessageId: "m2",
        expandedSummary: body,
        consumedBlockIds: [],
        manageableToolIds: [],
        manageableMessageIds: ["m0"],
        preserveCallIds: [],
        preserveMessageIds: [],
        outputAuthorityEvidence: { messagePreserveIds: [], externalBases: [] },
        guardCurrentTurn: true,
        newSummaryTokens: summary,
        liveRemoved: 1_000,
    } as unknown as StagedOperationDraft)
    const prepared = prepareStagedQueue(state, messages, noopLogger)
    const compiled = compileQueue(
        messages,
        new Map() as ActiveRepresentationTable,
        prepared.ops,
        currency(state),
    )
    assert.equal(compiled.valid, true)
    assert.equal((compiled as { empty: boolean }).empty, false)
    const plan = (compiled as { plan: UnboundComposedQueuePlan }).plan
    const commit: CommitBoundary = {
        kind: "tool-call",
        messageId: "m2",
        partId: "execute",
        callId: "execute-call",
    }
    const bound = bindCommitCandidate({
        state,
        raw: buildRawMessageIndex(messages),
        prepared,
        plan,
        commitBoundary: commit,
        reading: currency(state).reading,
        countSummaryTokens: (text) => activeOrdinaryCounter(state).count(text),
        resolveRegionEvidence: () => null,
    })
    const commitReady = prepareDegradedCommitCandidate(state, prepared, bound)
    return { plan, bound, prepared: commitReady, messages }
}

function testConfig(enabled = true): any {
    return {
        contextAwareness: {
            enabled,
            mode: "optimize",
            thresholds: { advisory: 0, managementPhase: 90, critical: 94 },
            accumulationInterval: { cyclic: 0, optimize: 150_000 },
            assessmentStepLimit: 3,
            hardFloor: { enabled: false, retentionPct: 0.5 },
            sunsetSteps: 6,
            modeAutoThreshold: 300_000,
            agentModes: {},
            modelModes: {},
            disabledAgents: [],
            promotion: { enabled: true },
            reset: { enabled: false },
            overflowProtection: {
                enabled: true,
                safetyMargin: 2_000,
                operationalRoom: 4_000,
                deprioritizeBelowTokens: 100,
                maxWithheldOutputs: 16,
                reRunSafeTools: ["read", "grep", "glob", "list"],
                excludedTools: [],
                anthropicTokenFactor: 1,
            },
        },
        commands: { enabled: true, protectedTools: [] },
        tools: {
            settings: { protectedTools: [] },
            prune: { permission: "allow" },
            distill: { permission: "allow" },
            compress: { permission: "allow", protectedTools: [] },
        },
        stepProtection: { enabled: false, steps: 0 },
        protectedFilePatterns: [],
        protectedUserMessages: true,
        hostPermissions: { agentToolPermissions: new Map() },
        compactionAuto: false,
    }
}

async function loadActualPreCReader(): Promise<any> {
    // Fresh retained evidence root. The source plugin reads exact Git-object bytes; no checkout,
    // historical patch, or copied current module can silently turn this into a compatibility shim.
    const evidenceRoot = mkdtempSync(join(tmpdir(), "cp053-e1-reader-"))
    const outfile = join(evidenceRoot, "reader.mjs")
    const readGit = (path: string) =>
        execFileSync("git", ["show", `${PRE_C_COMMIT}:${path}`], {
            cwd: ROOT,
            encoding: "utf8",
        })
    const exists = (path: string) => {
        try {
            execFileSync("git", ["cat-file", "-e", `${PRE_C_COMMIT}:${path}`], {
                cwd: ROOT,
                stdio: "ignore",
            })
            return true
        } catch {
            return false
        }
    }
    await build({
        entryPoints: ["pre-c:lib/state/state.ts"],
        outfile,
        bundle: true,
        platform: "node",
        format: "esm",
        target: "node24",
        nodePaths: [join(ROOT, "node_modules")],
        logLevel: "silent",
        plugins: [{
            name: "exact-pre-c-git-reader",
            setup(esbuild) {
                esbuild.onResolve({ filter: /^pre-c:/ }, (args) => ({
                    path: args.path.slice("pre-c:".length),
                    namespace: "pre-c",
                }))
                esbuild.onResolve({ filter: /.*/, namespace: "pre-c" }, async (args) => {
                    if (!args.path.startsWith(".")) {
                        return esbuild.resolve(args.path, {
                            resolveDir: ROOT,
                            kind: args.kind,
                        })
                    }
                    const raw = posix.normalize(posix.join(posix.dirname(args.importer), args.path))
                    const candidates = [raw, `${raw}.ts`, `${raw}.json`, posix.join(raw, "index.ts")]
                    const path = candidates.find(exists)
                    if (!path) throw new Error(`Pre-C source import not found: ${raw}`)
                    return { path, namespace: "pre-c" }
                })
                esbuild.onLoad({ filter: /.*/, namespace: "pre-c" }, (args) => ({
                    contents: readGit(args.path),
                    loader: args.path.endsWith(".json") ? "json" : "ts",
                    resolveDir: ROOT,
                }))
            },
        }],
    })
    return import(`${pathToFileURL(outfile).href}?commit=${PRE_C_COMMIT}`)
}

describe("CP-ctx-053 Phase C — qualification and active arithmetic", () => {
    it("separates validated qualification, runtime availability, and rollback", async () => {
        const { selected, registry: available } = await registry()
        assert.equal((MODEL_REGISTRATIONS as any).set, undefined)
        assert.equal(available.resolvePreferred(IDENTITY), selected)
        assert.equal(available.resolvePreferred({ ...IDENTITY, apiModelId: "claude-sonnet-5" }), available.legacy)
        assert.equal(available.resolvePreferred({ ...IDENTITY, providerId: "other" }), available.legacy)

        const rollback = new Map(MODEL_REGISTRATIONS)
        // CP-ctx-058 A1 vocabulary: the retired `state: "provisional"` is now `admission:
        // "unavailable"` — a registered id carrying no admitted profile. The rollback duty is
        // unchanged: de-qualifying Opus must stop NEW selection while resolveDescriptor still
        // serves an already-active HOLD.
        rollback.set("claude-opus-5", { apiModelId: "claude-opus-5", admission: "unavailable" })
        const { registry: rolledBack } = await registry(undefined, rollback)
        assert.equal(rolledBack.resolvePreferred(IDENTITY), rolledBack.legacy)
        assert.ok(rolledBack.resolveDescriptor(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR))

        const warnings: unknown[] = []
        const unavailable = await createOrdinaryCounterRegistry({
            legacyCounter: LEGACY_BODY_COUNTER,
            logger: { warn: (_message, details) => warnings.push(details) },
            selectedCounterLoader: async () => {
                throw new Error("test-only initialization failure")
            },
            // DECLARED, and required here: the loader throws, so no candidate descriptor exists to
            // infer from. With two registered dependencies an unattributable failure is refused
            // outright rather than recorded against a guessed one.
            selectedCounterProfileId: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
        })
        assert.equal(unavailable.resolvePreferred(IDENTITY), unavailable.legacy)
        assert.equal(warnings.length, 1)
        // CP-ctx-058 EP-B row 5: engine-initialization failure is its own admission outcome. The
        // fallback must CARRY the failure reason, not merely return a legacy counter that looks
        // identical to "no qualified registration exists".
        const failedSelection = unavailable.selectPreferred(IDENTITY)
        assert.equal(failedSelection.basis, "declared-fallback")
        assert.equal(failedSelection.admission, "unavailable")
        assert.match(failedSelection.reason ?? "", /claudeUtokV5Opus failed to initialize/)
        assert.match(failedSelection.reason ?? "", /test-only initialization failure/)
        // NEGATIVE CONTROL: an unregistered model reaches the SAME counter on the SAME registry by
        // a different route, so the reason discriminates rather than reporting a constant.
        const unregisteredReason =
            unavailable.selectPreferred({ ...IDENTITY, apiModelId: "claude-unregistered" }).reason ?? ""
        assert.match(unregisteredReason, /no qualified profile/)
        assert.doesNotMatch(unregisteredReason, /failed to initialize/)
    })

    it("retains active legacy arithmetic at the anchor and permits local handoff only after it", async () => {
        const { registry: counters } = await registry()
        const state = createSessionState(counters)
        state.sessionId = "ses_handoff"
        const a = assistant(state, "a1", 100)
        state.ordinaryCounterEpoch = buildOrdinaryCounterEpoch(IDENTITY, counters.legacy)
        state.ordinaryReadingIdentity = IDENTITY
        state.acceptedReadingBinding = {
            sessionId: state.sessionId,
            reading: { messageId: "a1", stepFinishPartId: "a1-finish", timeCreated: 100 },
            identity: IDENTITY,
        }
        state.contextAwareness.postManagementBaseline = {
            active: true,
            baselineCount: 70_000,
            baselineUsagePct: 7,
            anchorMessageId: "a1",
            anchorCreatedAt: 100,
            overflowReasoningCarry: 11,
        }
        const params = createReadingProvenanceHandler(new Map([[state.sessionId, state]]))
        await params({
            sessionID: state.sessionId,
            assistantMessageID: "a1",
            model: { providerID: "anthropic", id: "opus-alias", api: { id: "claude-opus-5" } },
        }, {})
        const atAnchor = observeReadingCurrency(state, [a], selectProviderReading([a])!)!
        assert.equal(parseOrdinaryCounterEpoch(atAnchor.epoch)?.bodyProfileId, LEGACY_BODY_PROFILE_ID)
        assert.equal(atAnchor.relation, "same")

        const b = assistant(state, "b1", 200)
        await params({
            sessionID: state.sessionId,
            assistantMessageID: "b1",
            model: { providerID: "anthropic", id: "opus-alias", api: { id: "claude-opus-5" } },
        }, {})
        const afterAnchor = observeReadingCurrency(state, [a, b], selectProviderReading([a, b])!)!
        assert.equal(
            parseOrdinaryCounterEpoch(afterAnchor.epoch)?.bodyProfileId,
            CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
        )
        assert.equal(afterAnchor.relation, "transition")

        state.ordinaryRequestObservations.delete("b1")
        const unresolved = observeReadingCurrency(state, [a, b], selectProviderReading([a, b])!)!
        assert.equal(parseOrdinaryCounterEpoch(unresolved.epoch)?.bodyProfileId, LEGACY_BODY_PROFILE_ID)
        assert.equal(unresolved.identity.apiModelId, null)
    })
})

describe("CP-ctx-053 Phase C — V1/V2/V3 valuation", () => {
    // CP-ctx-058 L6b — RETIRED: "binds staged-placeholder V2 and exact bound-real V3
    // independently". Every assertion compared `ordinaryEffects` against `legacyPathEffects`,
    // i.e. asserted that TWO currencies exist and differ. §5.5 row 3 retires the second one.
    //
    // SUPERSEDED DUTY, and it was VERIFIED here rather than assumed. The V2/V3 label is NOT
    // re-aimable in place: after L6b `UnboundComposedQueuePlan` is {intents, ordinaryEffects,
    // overflowEffects, displaySummaries, commitDraft} and carries NO `representation` — the
    // label was a property of the legacy path's valuation of the plan, which is exactly what
    // §5.5 row 3 removes. It is single-homed on the surviving APPLIED record,
    // `StagedApplicationEffects.representation`, and all three of its values are asserted
    // there: "bound-real" at cp058-l5b-bound-real-preflight:188,274 and
    // cp058-l5b-ii-b-projection-valuation:1191,1520; "degraded-real-summary" at
    // cp058-l5b-degraded-real-summary:278,386 and cp058-l5b-once-valued-applied-effects:222,327;
    // "staged-placeholder" at cp058-l5b-degraded-real-summary:416,484 ("the honest label for no
    // correction"). The staged-placeholder ↔ bound-real contrast this test carried therefore
    // survives across those files, on the object that actually has a representation.

    it("keeps confusable equal totals equal but an independent perturbation separates them", async () => {
        // CP-ctx-058 L6b — the duty is UNCHANGED; only the second currency is replaced. This
        // test always asked: do two INDEPENDENTLY DENOMINATED valuations of one bound commit
        // agree when the currencies agree, and separate when one of them is perturbed? It used
        // legacy as the second currency, which §5.5 row 3 retires. It now uses two physically
        // distinct MODERN counters, so the discrimination survives the removal rather than
        // being deleted with the observation.
        //
        // ONE VARIABLE. Both counters carry the same descriptor, so they differ ONLY in their
        // count primitive: `perturbing` adds 7 to any text containing "PERTURB", `plain` does
        // not. The fixture's own premise is asserted below — without it, two counters that
        // happened to agree everywhere would let "no divergence" pass as "no perturbation".
        const { registry: perturbing } = await registry()
        const { registry: plain } = await registry((text) => LEGACY_BODY_COUNTER.count(text))

        const perturbingCounter = perturbing.resolvePreferred(IDENTITY)
        const plainCounter = plain.resolvePreferred(IDENTITY)
        assert.equal(
            perturbingCounter.count("ordinary summary"),
            plainCounter.count("ordinary summary"),
            "PREMISE: the two modern counters are confusable on unperturbed text",
        )
        assert.equal(
            perturbingCounter.count("PERTURB summary") - plainCounter.count("PERTURB summary"),
            7,
            "PREMISE: the perturbation is real, independent, and worth exactly 7",
        )

        const equalA = bindOneCompress(acceptedState(perturbing), "ordinary summary")
        const equalB = bindOneCompress(acceptedState(plain), "ordinary summary")
        assert.equal(
            equalA.bound.ordinaryEffects.finalSignedDelta,
            equalB.bound.ordinaryEffects.finalSignedDelta,
        )

        const perturbedA = bindOneCompress(acceptedState(perturbing), "PERTURB summary")
        const perturbedB = bindOneCompress(acceptedState(plain), "PERTURB summary")
        assert.notEqual(
            perturbedA.bound.ordinaryEffects.finalSignedDelta,
            perturbedB.bound.ordinaryEffects.finalSignedDelta,
        )
    })

    it("projects explicit execute from bound-real V3 and preflight from staged-placeholder V2", async () => {
        const { registry: counters } = await registry()
        const explicitState = acceptedState(counters)
        const explicit = bindOneCompress(explicitState, "PERTURB summary")
        // CP-ctx-058 L6b — the V3/V2 label is kept IN PLACE rather than re-homed. It used to be
        // read off the twin's writer (`ordinaryCounterpart.current.source` = "explicit-v3" /
        // "preflight-v2"), which §5.5 row 1 retires. Its successor is on the APPLIED ARM:
        // `ApplyStagedQueueResult.representation`, whose own docblock names it "what the
        // field-test corpus analysis discriminates the application paths by". So this test keeps
        // its title's duty on a surviving term instead of delegating it to the L5 suites.
        const appliedV3 = valueQueueApplication(explicit.prepared, explicit.bound)
        assert.equal(appliedV3.representation, "bound-real", "explicit execute denominates V3")
        const projected = projectPostInstallState(
            explicitState,
            explicit.prepared,
            explicit.bound,
            400,
            capturePreApplyEvidence(explicitState, 90, "explicit"),
            testConfig(),
            explicit.messages,
            appliedV3,
        )
        assert.equal(
            projected.contextAwareness.lastTokenCount,
            80_000 - explicit.bound.ordinaryEffects.finalSignedDelta,
        )

        const preflightState = acceptedState(counters)
        preflightState.agentName = "test-agent"
        preflightState.resolvedMode = "optimize"
        setContextCount(preflightState, {
            count: 999_000,
            usagePct: 100,
            provenance: "measured",
            basis: { kind: "establish" },
        })
        const messages = queueMessages(preflightState)
        const reading = messages[1]
        assert.ok(reading.info.role === "assistant")
        reading.info.tokens.input = 998_999
        establishTestAcceptedReading(preflightState, reading)
        const growth = estimatePostAnchorGrowth(preflightState, messages, {
            active: true, baselineCount: 999_000, baselineUsagePct: 100,
            anchorMessageId: "m1", anchorCreatedAt: 200, overflowReasoningCarry: 0,
        }, new Set(), selectedBodyCounter(preflightState), true)
        // m2 has four tools, each with input {} and body "body", plus one message frame.
        assert.equal(growth, 4 * (countBody(selectedBodyCounter(preflightState), "{}") +
            countBody(selectedBodyCounter(preflightState), "body")) + 4)
        assert.equal(growth, 12)
        stageOperation(preflightState, {
            tool: "prune",
            plannedDelta: 999,
            origins: new Map(),
            authoredKey: key(2, "prune"),
            callIDs: ["a"],
            targetDeltas: { a: 101 },
        })
        const applied = applyQueueOnOverflowPreflight(
            preflightState,
            testConfig(),
            noopLogger,
            messages,
            new Set(),
        )
        assert.ok(applied)
        // ⚠ CP-ctx-058 L6b — MEASURED, and it corrects this case's framing rather than confirming
        // it. Re-homing the retired `ordinaryCounterpart.current.source === "preflight-v2"` label
        // onto the applied arm's `representation` was tried as "staged-placeholder" and came back
        // 'bound-real'. The two labels are NOT the same claim, and the code is right:
        //
        //   - `source: "preflight-v2"` named WHICH WRITER wrote the counterpart pair.
        //   - `representation` names WHICH ARITHMETIC the deltas are in, and per its own docblock
        //     a caller "cannot compute this any more: whether an unbound application reports
        //     committed bytes or the staged plan depends on whether its valuation succeeded,
        //     which only `installStagedQueue` knows."
        //
        // That docblock also records the history that makes this the corrected answer: the old
        // labelling "reported `V2-staged-placeholder` even when a commit had bound", named there
        // as a latent proxy defect. This preflight DOES bind, so bound-real is the truth and the
        // title's "preflight from staged-placeholder V2" preserved the superseded framing. The
        // counterpart label was what masked it; removing the twin is what made it visible.
        assert.equal(
            applied.representation,
            "bound-real",
            "this preflight bound a commit, so its deltas are in committed-byte arithmetic",
        )
        assert.equal(
            preflightState.contextAwareness.lastTokenCount,
            999_000 + growth - applied.totalDelta,
        )
        assert.equal(preflightState.stagedOps.length, 0)
    })

    it("recomputes both survivor populations after partial tool-prune supersession", async () => {
        const { registry: counters } = await registry()
        const state = acceptedState(counters)
        const messages = queueMessages(state)
        stageOperation(state, {
            tool: "prune",
            plannedDelta: 999,
            origins: new Map(),
            authoredKey: key(2, "prune"),
            callIDs: ["a", "b"],
            targetDeltas: { a: 10, b: 30 },
        })
        stageOperation(state, {
            tool: "extract-distill",
            plannedDelta: 999,
            origins: new Map(),
            authoredKey: key(1, "distill"),
            callID: "a",
            replacementText: "replacement",
            originalTokens: 12,
            replacementTokens: 5,
        })
        const prune = state.stagedOps.find((op) => op.tool === "prune") as any
        assert.deepEqual(prune.callIDs, ["b"])
        assert.equal(prune.plannedDelta, 30)
        assert.deepEqual(Object.keys(prune.targetDeltas), ["b"])

        const prepared = prepareStagedQueue(state, messages, noopLogger)
        const active: ActiveRepresentationTable = new Map([
            ["a", { address: { callID: "a", parentMessageId: "m0", partId: "out-a" } } as any],
            ["b", { address: { callID: "b", parentMessageId: "m0", partId: "out-b" } } as any],
        ])
        const compiled = compileQueue(messages, active, prepared.ops, currency(state))
        assert.equal(compiled.valid, true)
        const plan = (compiled as { plan: UnboundComposedQueuePlan }).plan
        assert.equal(plan.ordinaryEffects.finalSignedDelta, 37)
    })

    it("rejects runtime counter traps before queue mutation, metadata now compiler-enforced", async () => {
        const { registry: counters } = await registry((text) => {
            if (text.includes("TRAP")) throw new Error("test-only trap")
            return LEGACY_BODY_COUNTER.count(text)
        })
        const state = acceptedState(counters)

        // CP-ctx-058 L6b — RE-HOMED, not deleted. The retired first arm asserted the throw
        // "Modern ordinary operation lacks paired per-target legacy valuation" — a fail-closed
        // guard whose entire subject was the SECOND currency's per-target metadata. It went with
        // `stagedDeltasOf`'s legacy guards, and note the direction: the ordinary terms beside
        // them are REQUIRED fields, so the derivations are now unconditional — a WIDENING, not a
        // loosening.
        //
        // Its duty — an operation cannot enter the queue without the metadata its valuation
        // needs — is carried by §5.5 row 2's sole-writer basis/origin invariant, and carried
        // MORE strongly: `setContextCount` takes `basis` as a REQUIRED parameter, so the
        // absent-metadata case is now unrepresentable at every call site rather than thrown at
        // one. A compiler-enforced property cannot be asserted at runtime; what a test can
        // assert is its observable consequence, which is that the sole writer never produces a
        // count without a basis.
        assert.ok(state.contextCountBasis, "PREMISE: the accepted state carries a basis")
        assert.equal(
            state.contextAwareness.lastTokenCount !== null,
            state.contextCountBasis !== null,
            "the sole writer keeps count and basis in step",
        )

        const messages = queueMessages(state)
        ;(messages[0].parts[0] as any).state.output = "TRAP"
        assert.throws(
            () => calculateToolTokenReductions(state, messages, ["a"], new Set()),
            /Ordinary body count failed/,
        )
        assert.equal(state.stagedOps.length, 0)
        // Same invariant, v7 access path: a failed body count records NO managed output. The
        // retired flat `manage.toolIds` mark is now the per-output revision stream.
        assert.equal(Object.keys(state.outputAuthority.outputs.revisions).length, 0)
        assert.doesNotThrow(() => estimateTokensBatch(["TRAP"]))
    })
})

describe("CP-ctx-053 Phase C — overflow ordinary base", () => {
    for (const ordinaryCount of [400_000, 410_000]) {
        for (const consumer of ["projectOverflow", "applyOverflowProtection"]) {
            // CP-ctx-058 L5a/L6b — SUPERSEDED DUTY, named per §6 gate 2.
            //
            // L5a: this case asserted `${consumer} uses L after real HOLD` — a modern derived base
            // taken from the legacy Claude-2 twin. §5.2's rows retire that: every row keeps the
            // ORDINARY-derived value as the base and denominates the local terms in P.
            //
            // L6b: THE L COMPANION IS GONE, and that is a real narrowing, stated rather than
            // glossed. The pair (M<L and M>L) separated "uses M" from "uses L" from "uses
            // max(M,L)". The L figure reached state only through `armPostManagementBaseline`'s
            // `legacyNewTokens` parameter, which §5.5 row 4 removes — so an L can no longer be
            // PLANTED, and the foil disposition that preserves other M/L pairs in this landing is
            // structurally unavailable here.
            //
            // What survives is genuine, and is why BOTH rows are kept rather than collapsed to
            // one: the two bases sit on OPPOSITE SIDES of the trigger (400,000 + 3,034 stays under
            // 406,000; 410,000 + 3,034 crosses it). They still discriminate a projection keyed on
            // the actual base from one keyed on a constant, and still exercise the gate in both
            // directions. Collapsing to a single base would leave the gate tested one way only.
            it(`${consumer} uses the ordinary base after real HOLD (M=${ordinaryCount})`, async () => {
                const { registry: counters } = await registry()
                const state = acceptedState(counters)
                const config = testConfig()
                state.agentName = "test-agent"
                state.resolvedMode = "optimize"
                state.modelInputLimit = 408_000
                const anchor = assistant(state, "a1", 100, 900_000)
                state.contextAwareness.overflowReasoningCarry = 13
                armPostManagementBaseline(state, [anchor], ordinaryCount, 40)

                // The real reconciliation/applier must HOLD, not adopt raw usage or switch to legacy.
                updateContextUsage(state, config, noopLogger, [anchor], new Set(), false)
                assert.equal(activeOrdinaryCounter(state).profileId, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId)
                assert.notEqual(activeOrdinaryCounter(state), counters.legacy)
                assert.equal(state.contextAwareness.lastTokenCountProvenance, "derived")
                assert.equal(state.contextAwareness.lastTokenCount, ordinaryCount)
                assert.equal(state.overflowBoundEffects.growthCharge, 0)
                assert.equal(state.overflowBoundEffects.suppressionCharge ?? 0, 0)
                assert.equal(state.contextAwareness.overflowReasoningCarry, 24)
                // §5.3 step 2 — the step BOUND a transaction, and its profile is the modern Opus
                // one. Asserted positively: it is what makes "base in M" a lineage decision rather
                // than a coincidence of which number happened to be read.
                assert.equal(
                    state.overflowBoundEffects.transaction?.currency.profile?.profileId,
                    CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
                )
                assert.equal(state.overflowBoundEffects.transaction?.origin, "ordinary-epoch")
                assert.equal(state.overflowBoundEffects.transaction?.base, ordinaryCount)
                const expected = ordinaryCount + 24 + 3_000 + 10

                if (consumer === "projectOverflow") {
                    const projection = projectOverflow(state, config, [anchor], new Set())
                    assert.ok(projection)
                    assert.deepEqual(projection.components, {
                        baseTokens: ordinaryCount,
                        reasoningCarry: 24,
                        postReadingGrowth: 0,
                        imageMediaTokens: 0,
                        providerToolOverhead: 0,
                        futureIcmInjection: 3_000,
                        messageIdTags: 10,
                    })
                    assert.equal(projection.projected, expected)
                } else {
                    // CP-ctx-058 L6b — the "overflow does not disturb the sticky baseline" duty is
                    // RE-HOMED, not dropped: it was read off the twin's paired copy
                    // (`ordinaryCounterpart.baseline`), and moves to the surviving baseline the
                    // arming writer actually maintains. Freshness itself is §5.5 row 4's preserved
                    // property and is untouched by this landing.
                    const baseline = structuredClone(state.contextAwareness.postManagementBaseline)
                    const result = applyOverflowProtection(state, noopLogger, config, [anchor], new Set())
                    assert.equal(result.projectedBefore, expected)
                    assert.equal(result.projectedAfter, expected)
                    assert.equal(result.triggerThreshold, 406_000)
                    // The gate moves with the base: 400,000 + 3,034 stays under the 406,000
                    // trigger, 410,000 + 3,034 crosses it. Keyed on `ordinaryCount` because the
                    // base IS the ordinary count — a projection keyed on a constant fails one of
                    // these two rows whichever constant it picked.
                    assert.equal(result.triggered, ordinaryCount === 410_000)
                    assert.equal(result.withheldCount, 0)
                    assert.deepEqual(state.contextAwareness.postManagementBaseline, baseline)
                    if (result.triggered) {
                        assert.equal(state.contextAwareness.lastTokenCount, expected)
                        assert.equal(state.contextAwareness.overflowReasoningCarry, 0)
                    }
                }
            })
        }
    }

    it("projects the bound-real execute writer's V3 count before any overflow-common rebase", async () => {
        const { registry: counters } = await registry()
        const state = acceptedState(counters)
        const execution = bindOneCompress(state, "PERTURB summary")
        const applied = valueQueueApplication(execution.prepared, execution.bound)
        const projected = projectPostInstallState(
            state,
            execution.prepared,
            execution.bound,
            400,
            capturePreApplyEvidence(state, 90, "explicit"),
            testConfig(),
            execution.messages,
            applied,
        )
        // CP-ctx-058 L6b — the V3 WRITER'S IDENTITY moves from the twin's writer label
        // (`ordinaryCounterpart.current.source === "explicit-v3"`) to the applied arm's own
        // representation, which is the surviving single home for that distinction.
        assert.equal(applied.representation, "bound-real")
        assert.equal(activeOrdinaryCounter(projected).profileId, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId)
        assert.equal(projected.contextAwareness.lastTokenCountProvenance, "derived")
        const projection = projectOverflow(projected, testConfig(), execution.messages, new Set())
        assert.ok(projection)
        // CP-ctx-058 L5a/L6b — SUPERSEDED DUTY, and the FOIL IS REPLACED rather than dropped.
        //
        // L5a: this asserted `baseTokens === legacyCount`, the V3 writer's LEGACY counterpart.
        // §5.2 keeps the ordinary-derived value as the base, so the bound-real execute writer's
        // own V3 ORDINARY count is what the projection must carry before any overflow-common
        // rebase.
        //
        // L6b: the discriminating `notEqual` ran against the legacy count, which is gone. A bare
        // `baseTokens === lastTokenCount` would be near-vacuous — it would pass for any projection
        // that read the state at all. The confusable that actually matters is the PRE-EXECUTION
        // base: a projection that ignored the execute writer entirely would carry 80,000. So the
        // base is pinned POSITIVELY to the V3 writer's own arithmetic, and 80,000 is the foil.
        const v3Count = 80_000 - execution.bound.ordinaryEffects.finalSignedDelta
        assert.notEqual(v3Count, 80_000, "PREMISE: the execute writer actually moved the count")
        assert.equal(projected.contextAwareness.lastTokenCount, v3Count)
        assert.equal(projection.components.baseTokens, v3Count)
        assert.notEqual(projection.components.baseTokens, 80_000)
        const result = applyOverflowProtection(projected, noopLogger, testConfig(), execution.messages, new Set())
        assert.equal(result.projectedBefore, projection.projected)
        assert.equal(result.triggered, false)
    })

    it("keeps measured/common-O origins and legacy/no-epoch counts on their incumbent base", async () => {
        const { registry: counters } = await registry()
        for (const origin of ["measured", "overflow-common", "legacy-epoch", "no-epoch"]) {
            const state = origin === "measured" || origin === "overflow-common"
                ? acceptedState(counters)
                : createSessionState()
            state.modelContextLimit = 1_000_000
            state.contextAwareness.usableCapacity = 1_000_000
            if (origin === "legacy-epoch") {
                state.ordinaryCounterEpoch = buildOrdinaryCounterEpoch(IDENTITY, state.ordinaryCounters.legacy)
            }
            setContextCount(state, {
                count: 80_000,
                usagePct: 8,
                provenance: origin === "measured" ? "measured" : "derived",
                basis: { kind: "establish" },
            })
            // CP-ctx-058 L6b — the counterpart set-up and its selective nulling are gone with the
            // twin. They encoded "only modern-derived counts require a counterpart"; with one
            // currency there is no pair to require, and the four origins below keep their
            // incumbent base for the reason that always mattered — the base is whatever the sole
            // writer put there, whatever produced it.
            const messages = [assistant(state, "a1", 100)]
            const projection = projectOverflow(state, testConfig(), messages, new Set())
            assert.ok(projection, origin)
            assert.equal(projection.components.baseTokens, 80_000, origin)
            assert.equal(projection.projected, 83_010, origin)
            const result = applyOverflowProtection(state, noopLogger, testConfig(), messages, new Set())
            assert.equal(result.projectedBefore, 83_010, origin)
            assert.equal(result.triggered, false, origin)
        }
    })

    /**
     * CP-ctx-058 L5a/L6b — SUPERSEDED DUTY, and the most consequential in this file. Read the
     * narrowing here rather than inferring it from the diff.
     *
     * ORIGINALLY: a missing or mismatched legacy counterpart made BOTH overflow consumers THROW.
     * The throw came from `currentLegacyPathCount`, which `getProjectionBase` called for a
     * `derived` base. L5a removed that call (§5.2 makes the base the ordinary-derived value) and
     * re-pointed the case at three claims: (1) the pure consumer projects from M and mutates
     * nothing; (2) the acting consumer RECOVERS rather than throwing, so the transport floor
     * survives the defect; (3) the retired predicate still throws WHERE IT STILL LIVES —
     * explicitly "until L6 retires it".
     *
     * L6b IS that landing. Claim 3 retires with `currentLegacyPathCount` (§5.5 row 1). Claims 1
     * and 2 lose their VECTOR, not merely their expectation: all five defects
     * (`missing`, `ordinaryCount`, `epoch`, `ordinaryCounterId`, `legacyCounterId`) were injected
     * into `state.ordinaryCounterpart.current`, and that field no longer exists. The guard's whole
     * subject was a MIXED-BASIS calculation between two currencies; with one currency, mixing is
     * not detected-and-refused but unrepresentable. That is the same shape as `context-count.ts`'s
     * `epochResolvable` guard dying with its witness — the property becomes structural.
     *
     * WHAT IS KEPT, and why it is not merely the leftovers: `projectOverflow`'s PURITY is an
     * independent invariant that never depended on the counterpart. A pure projector that
     * silently mutated state would corrupt the acting consumer that runs straight after it, on
     * the one path whose job is keeping the request sendable. It is asserted below against both
     * state and messages.
     *
     * ⚠ HONEST RESIDUAL, recorded for L6c rather than papered over: the general property "an
     * accounting defect cannot disable the transport floor" now has NO direct test, because its
     * only representable vector was the counterpart. If a successor finds a surviving defect
     * vector (a malformed `contextCountBasis` against a set `lastTokenCount`, say), claim 2
     * deserves a home again.
     */
    it("projects purely from the ordinary base and runs the floor without mutating its inputs", async () => {
        const { registry: counters } = await registry()
        const state = acceptedState(counters)
        state.modelInputLimit = 10_000
        const messages = queueMessages(state)
        ;(messages[0].parts[0] as any).state.output = "recoverable body ".repeat(1_000)
        armPostManagementBaseline(state, messages, 400_000, 40)
        assert.notEqual(activeOrdinaryCounter(state), counters.legacy)

        // 1 — the pure consumer projects from M, and mutates neither state nor messages.
        const before = structuredClone({ ...state, ordinaryCounters: null })
        const beforeMessages = structuredClone(messages)
        const projection = projectOverflow(state, testConfig(), messages, new Set())
        assert.ok(projection)
        assert.equal(projection.components.baseTokens, 400_000)
        assert.deepEqual({ ...state, ordinaryCounters: null }, before)
        assert.deepEqual(messages, beforeMessages)

        // 2 — the acting consumer runs the floor.
        const result = applyOverflowProtection(state, noopLogger, testConfig(), messages, new Set())
        assert.equal(result.triggered, true)
        assert.ok(result.withheldCount > 0)
    })

    // CP-ctx-058 L5a — SUPERSEDED DUTY: the charges were added to L. §5.2 makes the base M, so the
    // same two independently-clamped charges now adjust the ordinary base. The CLAMPING contract
    // this case exists for is untouched — each charge is still clamped separately, so a negative
    // in one cannot cancel a real charge in the other, which is what the four [50,-80] / [-80,70]
    // / [50,70] / [0,0] rows discriminate.
    it("adds independently clamped growth and suppression charges to M, retaining the seven terms", async () => {
        const { registry: counters } = await registry()
        for (const [growthCharge, suppressionCharge, charge] of [[50, -80, 50], [-80, 70, 70], [50, 70, 120], [0, 0, 0]]) {
            const state = acceptedState(counters)
            const messages = [assistant(state, "a1", 100)]
            armPostManagementBaseline(state, messages, 400_000, 40)
            state.contextAwareness.overflowReasoningCarry = 13
            state.overflowBoundEffects = { fullProjectionRequired: false, growthCharge, suppressionCharge }
            const projection = projectOverflow(state, testConfig(), messages, new Set())
            assert.ok(projection)
            assert.deepEqual(projection.components, {
                baseTokens: 400_000 + charge,
                reasoningCarry: 13,
                postReadingGrowth: 0,
                imageMediaTokens: 0,
                providerToolOverhead: 0,
                futureIcmInjection: 3_000,
                messageIdTags: 10,
            })
            assert.equal(projection.projected, 403_023 + charge)
            const result = applyOverflowProtection(state, noopLogger, testConfig(), messages, new Set())
            assert.equal(result.projectedBefore, 403_023 + charge)
            assert.equal(result.triggered, false)
        }
    })
})

describe("CP-ctx-053 Phase C — process counterpart and modern persistence", () => {
    // CP-ctx-058 L6b — SUPERSEDED DUTY, named per §6 gate 2. Two things retire here and one
    // survives, and they are easy to confuse.
    //
    // RETIRED (1): the throw "Modern derived context count requires a paired legacy witness".
    // `setContextCount`'s witness block is gone (§5.5 rows 1–2); its replacement is the REQUIRED
    // `basis` disposition, which the compiler enforces at every call site rather than a runtime
    // guard refusing one shape.
    //
    // RETIRED (2): the counterpart's own `baseline` MIRROR, and with it the `baseline:
    // {kind:"set"|"retain"|"clear"}` directives that drove it. Source-verified while making this
    // call: `setContextCount` now contains ZERO references to `postManagementBaseline` — the
    // directive only ever addressed the twin's copy, never the real sticky baseline.
    //
    // SURVIVES: the REAL baseline lifecycle, owned by `armPostManagementBaseline` and asserted
    // below on `contextAwareness.postManagementBaseline` — armed with an anchor it records that
    // anchor; armed with no anchor there is no baseline; compaction clears it; session reset
    // clears state while PRESERVING the process registry. That is §5.5 row 4's preserved
    // property, and it is the thing the retired mirror was mirroring.
    it("preserves the baseline lifecycle across arm, compaction and session reset", async () => {
        const { registry: counters } = await registry()
        const state = acceptedState(counters)

        setContextCount(state, {
            count: 100,
            usagePct: 1,
            provenance: "measured",
            basis: { kind: "establish" },
        })
        const messages = [assistant(state, "owner", 200)]
        armPostManagementBaseline(state, messages, 80, 1)
        assert.equal(state.contextAwareness.lastTokenCount, 80)
        assert.equal(state.contextAwareness.postManagementBaseline?.anchorMessageId, "owner")
        assert.equal(state.contextAwareness.postManagementBaseline?.baselineCount, 80)

        setContextCount(state, {
            count: 75,
            usagePct: 1,
            provenance: "derived",
            basis: { kind: "establish" },
        })
        assert.equal(state.contextAwareness.lastTokenCount, 75)

        resetOnCompaction(state, noopLogger)
        assert.equal(state.contextAwareness.postManagementBaseline, null)
        const processRegistry = state.ordinaryCounters
        resetSessionState(state)
        assert.equal(state.ordinaryCounters, processRegistry)
        assert.equal(state.contextAwareness.postManagementBaseline, null)

        const noAnchor = acceptedState(counters)
        armPostManagementBaseline(noAnchor, [], 60, 1)
        assert.equal(noAnchor.contextAwareness.lastTokenCount, 60)
        assert.equal(noAnchor.contextAwareness.postManagementBaseline, null)
    })

    // CP-ctx-058 L6b — the duty SURVIVES and the FOIL survives with it, which is why this case is
    // adapted rather than retired. "Both currencies" no longer means the twin: the op's paired
    // valuation is gone, but `state.ordinaryCounters.legacy` is a SANCTIONED SURVIVOR (the Claude-2
    // counter, still registered and still selectable by a no-epoch session), and
    // `estimatePostAnchorGrowth` takes its counter as a parameter. So the two walks below still
    // price ONE population in two physically distinct currencies and still agree at zero — which
    // is the actual claim, and one a single walk could not make. Only the paired COUNTERPART
    // assertion retires.
    it("HOLD/R2 counts one population whichever counter prices it", async () => {
        const { registry: counters } = await registry()
        const state = acceptedState(counters)
        const anchor = assistant(state, "a1", 100, 900_000)
        state.contextAwareness.postManagementBaseline = {
            active: true,
            baselineCount: 400_000,
            baselineUsagePct: 40,
            anchorMessageId: "a1",
            anchorCreatedAt: 100,
            overflowReasoningCarry: 11,
        }
        setContextCount(state, {
            count: 400_000,
            usagePct: 40,
            provenance: "derived",
            basis: { kind: "establish" },
        })
        assert.equal(
            estimatePostAnchorGrowth(
                state,
                [anchor],
                state.contextAwareness.postManagementBaseline!,
                new Set(),
                activeOrdinaryCounter(state),
            ),
            0,
        )
        assert.equal(
            estimatePostAnchorGrowth(
                state,
                [anchor],
                state.contextAwareness.postManagementBaseline!,
                new Set(),
                state.ordinaryCounters.legacy,
            ),
            0,
        )
        const selected = selectProviderReading([anchor])!
        const outcome = computeReconciliation({
            state,
            config: { contextAwareness: { thresholds: { advisory: 0, managementPhase: 90, critical: 94 }, accumulationInterval: { cyclic: 0, optimize: 150_000 }, hardFloor: { enabled: false, retentionPct: 0.5 }, assessmentStepLimit: 3, sunsetSteps: 6 } } as any,
            policy: { mode: "optimize", thresholds: { advisory: 0, managementPhase: 90, critical: 94 }, accumulationInterval: 150_000, assessmentStepLimit: 3, hardFloor: { enabled: false, retentionPct: 0.5 }, sunsetSteps: 6 } as any,
            messages: [anchor],
            compressionOmittedMessageIds: new Set(),
            isNewTurn: true,
            ordinaryCurrency: {
                identity: IDENTITY,
                epoch: state.ordinaryCounterEpoch!,
                relation: "same",
                requestMismatch: false,
                preserveLegacyBaseline: false,
                binding: state.acceptedReadingBinding,
            },
        }) as any
        assert.equal(outcome.transition.resultingContextAwareness.count.count, 400_000)
        assert.equal(selected.info.id, "a1")
    })

    // CP-ctx-058 L6b — the RELEASE duty is untouched; only the paired counterpart's mirror of it
    // retires. The two raw directions (below the baseline and above it) are the discrimination
    // this case exists for — R1 releases UNCONDITIONALLY, higher OR lower, so a weak or failed
    // operation is never masked — and both rows are kept.
    it("releases post-anchor raw readings in either direction", async () => {
        const { registry: counters } = await registry()
        for (const raw of [250_000, 650_000]) {
            const state = acceptedState(counters)
            const anchor = assistant(state, "a1", 100, 900_000)
            armPostManagementBaseline(state, [anchor], 400_000, 40)
            const next = assistant(state, `c-${raw}`, 200, raw)
            const params = createReadingProvenanceHandler(new Map([[state.sessionId!, state]]))
            await params({
                sessionID: state.sessionId!,
                assistantMessageID: next.info.id,
                model: { providerID: "anthropic", id: "opus-alias", api: { id: "claude-opus-5" } },
            }, {})
            const observed = observeReadingCurrency(
                state,
                [anchor, next],
                selectProviderReading([anchor, next])!,
            )!
            const outcome = computeReconciliation({
                state,
                config: testConfig(),
                policy: { mode: "optimize", thresholds: { advisory: 0, managementPhase: 90, critical: 94 }, accumulationInterval: 150_000, assessmentStepLimit: 3, hardFloor: { enabled: false, retentionPct: 0.5 }, sunsetSteps: 6 } as any,
                messages: [anchor, next],
                compressionOmittedMessageIds: new Set(),
                isNewTurn: false,
                ordinaryCurrency: observed,
            }) as any
            assert.equal(outcome.transition.resultingContextAwareness.count.count, raw)
        }
    })

    it("keeps repeat explicit accounting valid after overflow-common and HOLD paired writers", async () => {
        const { registry: counters } = await registry()
        for (const mode of ["overflow", "hold"] as const) {
            const state = acceptedState(counters)
            if (mode === "overflow") {
                armPostManagementBaseline(state, [assistant(state, "a1", 100)], 70_000, 7)
                setContextCount(state, {
                    count: 90_000,
                    usagePct: 9,
                    provenance: "derived",
                    basis: { kind: "establish" },
                })
            } else {
                setContextCount(state, {
                    count: 75_000,
                    usagePct: 8,
                    provenance: "derived",
                    basis: { kind: "establish" },
                })
            }
            // CP-ctx-058 L6b — the duty is unchanged and is re-aimed, not dropped: a REPEAT
            // explicit accounting must denominate from the incumbent count, whichever writer left
            // it there. The two modes are the discrimination (an overflow-common write at 90,000
            // vs a HOLD write at 75,000), so a projection that ignored the incumbent and used a
            // fixed base fails one of them. Only the LEGACY incumbent retires.
            const before = state.contextAwareness.lastTokenCount!
            const operation = bindOneCompress(state, "PERTURB repeat")
            const applied = valueQueueApplication(operation.prepared, operation.bound)
            const projected = projectPostInstallState(
                state,
                operation.prepared,
                operation.bound,
                400,
                capturePreApplyEvidence(state, 90, "explicit"),
                testConfig(),
                operation.messages,
                applied,
            )
            assert.equal(applied.representation, "bound-real", mode)
            assert.equal(
                projected.contextAwareness.lastTokenCount,
                before - operation.bound.ordinaryEffects.finalSignedDelta,
                mode,
            )
        }
    })

    // CP-ctx-058 L6b — SUPERSEDED DUTY: "common O/O" asserted that an overflow write set the
    // ordinary and legacy counts EQUAL, which is a claim about two currencies and retires with the
    // second one. The other half of the title is the half that survives, and it is the more
    // valuable half: an actual overflow write must NOT disturb a valid post-management baseline.
    // Re-homed from the counterpart's mirror onto the real baseline the arming writer owns.
    it("retains the valid baseline branch across an actual overflow write", async () => {
        const { registry: counters } = await registry()
        const state = acceptedState(counters)
        state.modelInputLimit = 1_000_000
        const anchor = assistant(state, "a1", 100)
        armPostManagementBaseline(state, [anchor], 70_000, 7)
        const baseline = { ...state.contextAwareness.postManagementBaseline! }
        setContextCount(state, {
            count: 999_000,
            usagePct: 100,
            provenance: "measured",
            basis: { kind: "establish" },
        })
        const messages = queueMessages(state)
        const outcome = applyOverflowProtection(
            state,
            noopLogger,
            testConfig(),
            messages,
            new Set(),
        )
        assert.equal(outcome.triggered, true)
        assert.deepEqual(state.contextAwareness.postManagementBaseline, baseline)
    })

    it("prices a direct sweep in the selected counter and rebases on raw input", async () => {
        const { registry: counters } = await registry()
        const state = acceptedState(counters)
        state.agentName = "test-agent"
        state.resolvedMode = "optimize"
        const user = {
            info: {
                id: "u1",
                sessionID: state.sessionId,
                role: "user",
                time: { created: 50 },
                agent: "test-agent",
                model: { providerID: "anthropic", modelID: "opus-alias" },
            },
            parts: [{ type: "text", text: "sweep" }],
        } as unknown as WithParts
        const reading = assistant(state, "a1", 100)
        reading.parts.unshift({
            type: "tool",
            id: "sweep-part",
            callID: "sweep-call",
            tool: "read",
            state: { status: "completed", input: {}, output: "PERTURB swept body", time: { start: 1, end: 2 } },
        } as any)
        await handleSweepCommand({
            client: hostSessionClient([user, reading]),
            state,
            config: testConfig(),
            logger: noopLogger,
            sessionId: state.sessionId!,
            messages: [user, reading],
            args: ["1"],
            workingDirectory: "",
        } as any)
        // CP-ctx-058 L6b — RE-HOMED, and it lands on a term that answers the question more
        // directly than the twin did. The retired `notEqual(ordinaryCount, legacyCount)` proved
        // that the sweep had priced the swept body with the SELECTED counter rather than the
        // Claude-2 one — inferred from the two figures disagreeing, which only worked because the
        // fixture's "PERTURB" body makes them disagree by 7. §5.5 row 2's `contextCountBasis`
        // states it outright: `basisId` is "what counted this value". Asserted positively against
        // the modern profile id, since an inequality across two id formats would pass vacuously.
        assert.equal(state.contextCountBasis?.basisId, CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId)

        // ⚠ CP-ctx-058 L6b — MEASURED, and it RETIRES a claim rather than re-homing it. The old
        // second half asserted `ordinaryCounterpart.baseline === null` after an awareness-disabled
        // raw preflight. Re-homing that onto the real sticky baseline was tried and came back
        // FALSE: `postManagementBaseline` is still {active:true, baselineCount:79996,
        // anchorMessageId:'a1'} at this point.
        //
        // So the pair's baseline was NOT a faithful mirror of the real one — it had its own
        // lifecycle, and "clears the pair baseline" was a claim about the pair's copy. That claim
        // retires with the pair; asserting it of `postManagementBaseline` would pin a falsehood.
        //
        // The re-home IS sound on the overflow paths, where it was checked the same way and held:
        // see "uses the ordinary base after real HOLD" and "retains the valid baseline branch
        // across an actual overflow write", both of which assert the real baseline is undisturbed
        // and both of which pass. Two of three re-homes verified, one falsified — recorded so a
        // successor does not re-attempt the third.
        preflightOverflowAccounting(state, testConfig(false), noopLogger, [user, reading])
        assert.equal(state.contextAwareness.lastTokenCountProvenance, "measured")
    })

    it("saves modern numeric continuity (CP-ctx-068 R2), still hides tagged stats, and holds then releases after restart", async () => {
        const { registry: counters } = await registry()
        const state = acceptedState(counters)
        state.stats.manageTokenCounter = 23
        state.stats.totalManageTokens = 47
        state.stats.counterEpoch = state.ordinaryCounterEpoch!
        state.accumulationAnchor = 12
        // A coherent post-management state: the hold armed at 70K replaced the count, with a
        // non-round 6,789 accumulated since the last zeroing, so the EFFECTIVE anchor is 63,211.
        setContextCount(state, { count: 70_000, usagePct: 7, provenance: "derived", basis: { kind: "establish" } })
        state.accumulationCounter = 6_789
        state.contextAwareness.postManagementBaseline = {
            active: true,
            baselineCount: 70_000,
            baselineUsagePct: 7,
            anchorMessageId: "a1",
            anchorCreatedAt: 100,
            overflowReasoningCarry: 11,
        }
        const raw: any = snapshotPersistedSessionState(state)
        // Stats are still hidden from the legacy scalars under modern arithmetic.
        assert.equal(raw.session.stats.manageTokenCounter, 0)
        assert.equal(raw.session.stats.totalManageTokens, 0)
        assert.deepEqual(raw.session.stats.epochTotals[state.ordinaryCounterEpoch!], {
            manageTokenCounter: 23,
            totalManageTokens: 47,
        })
        // CP-ctx-068 R2: the hold and the effective anchor are saved on the modern route.
        assert.deepEqual(raw.session.contextAwareness.postManagementBaseline, state.contextAwareness.postManagementBaseline)
        assert.equal(raw.session.accumulationAnchor, 63_211)

        // The hold's anchor message is the honest raw view for the save and the restore.
        const anchorRaw = [assistant(state, "a1", 100, 80_000)]
        assert.equal(await savePersistedSessionState(state.sessionId!, raw, noopLogger, { raw: anchorRaw }), true)
        const restored = createSessionState(counters)
        restored.sessionId = state.sessionId
        await restoreFromPersistence(restored, restored.sessionId!, noopLogger, anchorRaw)
        assert.equal(restored.ordinaryCounterEpoch, state.ordinaryCounterEpoch)
        assert.ok(restored.acceptedReadingBinding)
        assert.equal(restored.contextAwareness.lastTokenCount, 70_000, "the restored hold seeds the count")
        assert.equal(restored.contextAwareness.postManagementBaseline?.active, true)
        assert.equal(restored.accumulationAnchor, 63_211)
        assert.equal(restored.accumulationNeedsDerive, true)
        assert.equal(restored.stats.totalManageTokens, 47)
        assert.equal(restored.stats.manageTokenCounter, 23)

        const policy = { mode: "optimize", thresholds: { advisory: 0, managementPhase: 90, critical: 94 }, accumulationInterval: 150_000, assessmentStepLimit: 3, hardFloor: { enabled: false, retentionPct: 0.5 }, sunsetSteps: 6 } as any
        // The stale pre-management reading (the hold's own anchor) is HELD, not adopted raw: this is
        // the restart between execute-management and the next model call the hold exists for.
        restored.modelContextLimit = 1_000_000
        restored.contextAwareness.usableCapacity = 1_000_000
        const stale = assistant(restored, "a1", 100, 80_000)
        const observed = observeReadingCurrency(restored, [stale], selectProviderReading([stale])!)!
        assert.equal(observed.relation, "same")
        const outcome = computeReconciliation({
            state: restored,
            config: { contextAwareness: { thresholds: { advisory: 0, managementPhase: 90, critical: 94 }, accumulationInterval: { cyclic: 0, optimize: 150_000 }, hardFloor: { enabled: false, retentionPct: 0.5 }, assessmentStepLimit: 3, sunsetSteps: 6 } } as any,
            policy,
            messages: [stale],
            compressionOmittedMessageIds: new Set(),
            isNewTurn: false,
            ordinaryCurrency: observed,
        }) as any
        assert.equal(outcome.transition.resultingContextAwareness.count.count, 70_000)
        assert.equal(outcome.transition.resultingContextAwareness.count.provenance, "derived")
        assert.equal(outcome.transition.resultingAccumulation.counter, 6_789, "rebuilt at the held step")
        assert.equal(outcome.transition.resultingAccumulation.needsDerive, false)

        // A genuine post-anchor reading of the same model releases the hold and is adopted raw.
        const restoredHigh = createSessionState(counters)
        restoredHigh.sessionId = state.sessionId
        await restoreFromPersistence(restoredHigh, restoredHigh.sessionId!, noopLogger, anchorRaw)
        restoredHigh.modelContextLimit = 1_000_000
        restoredHigh.contextAwareness.usableCapacity = 1_000_000
        restoredHigh.modelLimitsFor = { ...IDENTITY }
        const high = assistant(restoredHigh, "a2", 200, 155_000)
        const highObserved = observeReadingCurrency(restoredHigh, [high], selectProviderReading([high])!)!
        assert.equal(highObserved.relation, "same", "R1 continues the same model on the new reading")
        const highOutcome = computeReconciliation({
            state: restoredHigh,
            config: testConfig(),
            policy,
            messages: [high],
            compressionOmittedMessageIds: new Set(),
            isNewTurn: false,
            ordinaryCurrency: highObserved,
        }) as any
        assert.equal(highOutcome.transition.resultingContextAwareness.count.count, 155_000)
        assert.equal(highOutcome.transition.resultingContextAwareness.count.provenance, "measured")
        assert.equal(highOutcome.transition.resultingAccumulation.counter, 155_000 - 63_211)
    })

    it("is admitted by the actual unmodified pre-C reader while preserving a producer-shaped region", async () => {
        const { registry: counters } = await registry()
        const state = acceptedState(counters)
        const fixture = JSON.parse(
            readFileSync(join(ROOT, "tests", "fixtures", "opencode-task-return-envelopes.json"), "utf8"),
        )
        const captured = (name: string) => {
            const item = fixture.cases.find((value: any) => value.name === name)
            assert.ok(item, `missing captured task-return fixture ${name}`)
            return item.text as string
        }
        const callbackMessageId = "msg_pre_c_callback_0001"
        const callbackPartId = "prt_pre_c_callback_0001"
        const callId = "toolu_pre_c_0001"
        const sourceMessages: any[] = [
            {
                info: { id: "msg_pre_c_start_0001", role: "assistant", sessionID: state.sessionId, time: { created: 50 } },
                parts: [{
                    id: "prt_pre_c_start_0001",
                    type: "tool",
                    tool: "task",
                    callID: callId,
                    state: {
                        status: "completed",
                        input: { description: "run the analysis" },
                        metadata: {
                            background: true,
                            sessionId: fixture.childSessionId,
                            jobId: fixture.childSessionId,
                            parentSessionId: state.sessionId,
                        },
                        output: captured("running.started"),
                    },
                }],
            },
            {
                info: { id: callbackMessageId, role: "user", sessionID: state.sessionId, time: { created: 60 } },
                parts: [{ id: callbackPartId, type: "text", synthetic: true, text: captured("completed.plain") }],
            },
        ]
        const classified = classifyAsyncCallbacks(sourceMessages).get(callbackMessageId)
        assert.equal(classified?.kind, "classified")
        if (classified?.kind !== "classified") throw new Error("callback classification failed")
        const target = {
            kind: "async-task-return-region" as const,
            parentMessageId: callbackMessageId,
            partId: callbackPartId,
            region: classified.value.regionTag,
        }
        const regionKey = asyncRegionKey(target)
        state.manage.regionEvidence[regionKey] = {
            target,
            witness: classified.witness,
            sourceDescription: "",
        }
        state.manage.regionRevisions[regionKey] = [{
            representation: { kind: "extract-distill", text: "pre-C preserved representation" },
            commit: {
                kind: "tool-call",
                messageId: "msg_pre_c_author_0001",
                partId: "prt_pre_c_author_0001",
                callId: "toolu_pre_c_author_0001",
            },
            authoredKey: {
                messageOrdinal: 0,
                messageCreatedAt: 70,
                messageId: "msg_pre_c_author_0001",
                partIndex: 0,
                partId: "prt_pre_c_author_0001",
                callId: "toolu_pre_c_author_0001",
            },
            source: "extract-distill",
        }]
        state.stats.manageTokenCounter = 12
        state.stats.totalManageTokens = 34
        state.stats.counterEpoch = state.ordinaryCounterEpoch!
        const current = snapshotPersistedSessionState(state) as any
        assert.equal(current.session.manage.regionEvidence[regionKey].sourceDescription, "")
        assert.equal(current.session.stats.manageTokenCounter, 0)
        // The old-reader claim is about CP-ctx-053's additive metadata in its v6 transport, not
        // about teaching a pre-v7 reader to decode CP-ctx-054's new envelope. Compose the current
        // metadata producer with the frozen pre-cutover v6 shell and write those historical bytes.
        const payload: any = historicalV6Snapshot()
        const { manage: currentManage, ...currentMetadata } = current.session
        Object.assign(payload, currentMetadata)
        payload.persistedVersion = 6
        payload.compressionOmissionAuthority = "journal"
        payload.manage = {
            ...payload.manage,
            regionEvidence: currentManage.regionEvidence,
            regionRevisions: currentManage.regionRevisions,
        }
        const sidecarPath = getSessionFilePath(state.sessionId!)
        mkdirSync(dirname(sidecarPath), { recursive: true })
        writeFileSync(sidecarPath, JSON.stringify(payload))

        const oldReader = await loadActualPreCReader()
        const restored = oldReader.createSessionState()
        restored.sessionId = state.sessionId
        const oldDecoded = await oldReader.restoreFromPersistence(
            restored,
            state.sessionId,
            noopLogger,
        )
        assert.ok(oldDecoded, "the actual unmodified pre-C reader must admit the sidecar")
        assert.equal(
            restored.manage.regionRevisions[regionKey][0].representation.text,
            "pre-C preserved representation",
        )
        assert.equal(restored.manage.regionEvidence[regionKey].sourceDescription, "")
        assert.equal(restored.stats.manageTokenCounter, 0)
        assert.equal(restored.stats.totalManageTokens, 0)
    })

    it("CP-ctx-068 T21 premise: the pre-C reader refuses a version-7 file as written by a newer ICM", async () => {
        // Why R2 may now save a modern anchor and hold: the one reader that ever admitted a modern
        // sidecar while dropping those fields is `e1f8797`, and it refuses EVERY v7 file outright
        // (`migration.ts` throws before any field is read). Every sidecar since `74b4095` is v7. The
        // control is the test above: the same reader admits a v6 shell.
        const { registry: counters } = await registry()
        const state = acceptedState(counters)
        state.accumulationCounter = 6_789
        state.accumulationAnchor = 1_234
        armPostManagementBaseline(state, [assistant(state, "a1", 100)], 70_000, 7)
        const snapshot = snapshotPersistedSessionState(state) as any
        assert.equal(snapshot.persistedVersion, 7, "PREMISE: this build writes v7")
        assert.equal(snapshot.session.accumulationAnchor, 70_000 - 6_789, "PREMISE: the modern anchor is written")
        assert.ok(snapshot.session.contextAwareness.postManagementBaseline, "PREMISE: the modern hold is written")
        assert.equal(
            await savePersistedSessionState(state.sessionId!, snapshot, noopLogger, {
                raw: [assistant(state, "a1", 100)],
            }),
            true,
        )
        const oldReader = await loadActualPreCReader()
        const restored = oldReader.createSessionState()
        restored.sessionId = state.sessionId
        const decoded = await oldReader.restoreFromPersistence(restored, state.sessionId, noopLogger)
        assert.equal(decoded, null, "the pre-C reader does not decode a v7 file")
        assert.match(
            String(restored.persistedStateUnreadable),
            /written by a newer ICM \(saved-state version 7, this build reads 6\)/,
        )
        assert.equal(restored.accumulationAnchor, undefined, "nothing was half-restored")
        assert.equal(restored.contextAwareness.postManagementBaseline, null)
    })

    it("residue from an earlier run cannot alias into this run's aggregate", async () => {
        // THE DISCRIMINATOR for the epoch randomization. `loadAllSessionStats` sums the whole
        // store for an epoch, so while the epoch was a fixed literal a sidecar left by a previous
        // run carried the same epoch under a different session id and summed in: 123 -> 246 ->
        // 369 across runs whenever `XDG_DATA_HOME` was shared.
        const STABLE = buildOrdinaryCounterEpoch(IDENTITY, {
            profileId: "test-modern-aggregate", // the OLD fixed literal
            algorithmRevision: "test-v1",
            assetId: "test-asset-v1",
        })!
        const residue = createSessionState()
        residue.sessionId = `ses_c_residue_${Math.random().toString(36).slice(2)}`
        residue.ordinaryCounterEpoch = STABLE
        residue.stats = { manageTokenCounter: 7, totalManageTokens: 123, counterEpoch: STABLE }
        await savePersistedSessionState(
            residue.sessionId,
            snapshotPersistedSessionState(residue) as any,
            noopLogger,
            { raw: [] },
        )

        const run = Math.random().toString(36).slice(2)
        const state = createSessionState()
        state.sessionId = `ses_c_stats_${run}`
        const mine = buildOrdinaryCounterEpoch(IDENTITY, {
            profileId: `test-modern-aggregate-${run}`,
            algorithmRevision: "test-v1",
            assetId: "test-asset-v1",
        })!
        state.ordinaryCounterEpoch = mine
        state.stats = { manageTokenCounter: 7, totalManageTokens: 123, counterEpoch: mine }
        await savePersistedSessionState(
            state.sessionId,
            snapshotPersistedSessionState(state) as any,
            noopLogger,
            { raw: [] },
        )

        const aggregated = await loadAllSessionStats(noopLogger, async () => [], mine)
        assert.equal(aggregated.totalTokens, 123, "residue under the stable epoch must not alias in")

        // CONTROL: the residue IS in the store. Without this, a passing `123` above could simply
        // mean nothing was seeded — the assertion would hold for the wrong reason.
        const residueAggregate = await loadAllSessionStats(noopLogger, async () => [], STABLE)
        assert.ok(
            residueAggregate.totalTokens >= 123,
            "premise: the seeded residue sidecar really is aggregatable under its own epoch",
        )
    })

    it("aggregates the selected modern epoch from tagged totals and rejects malformed maps", async () => {
        // CP-ctx-058 L4 close — THE EPOCH IS RANDOMIZED WITH THE SESSION.
        //
        // The session id was already per-run, but the epoch was a fixed literal — and
        // `loadAllSessionStats` sums the whole store FOR THAT EPOCH, not for that session. So
        // residue sidecars from earlier runs aliased in whenever `XDG_DATA_HOME` was shared, and
        // `totalTokens` climbed 123 -> 246 -> 369 across runs. Randomizing the epoch too makes the
        // aggregation scope unique per run, which is what the subject ("aggregates the selected
        // epoch") actually requires.
        const run = Math.random().toString(36).slice(2)
        const state = createSessionState()
        state.sessionId = `ses_c_stats_${run}`
        const selectedEpoch = buildOrdinaryCounterEpoch(IDENTITY, {
            profileId: `test-modern-aggregate-${run}`,
            algorithmRevision: "test-v1",
            assetId: "test-asset-v1",
        })!
        state.ordinaryCounterEpoch = selectedEpoch
        state.stats = {
            manageTokenCounter: 7,
            totalManageTokens: 123,
            counterEpoch: selectedEpoch,
        }
        const payload = snapshotPersistedSessionState(state) as any
        assert.doesNotThrow(() => serializeCandidateV7(payload, []))
        assert.throws(
            () => serializeCandidateV7({
                ...payload,
                session: { ...payload.session, stats: {
                    ...payload.session.stats,
                    epochTotals: { [selectedEpoch]: {
                        manageTokenCounter: "7",
                        totalManageTokens: 123,
                    } },
                } },
            }, []),
            /epochTotals value/,
        )
        await savePersistedSessionState(state.sessionId, payload, noopLogger, { raw: [] })
        const aggregated = await loadAllSessionStats(noopLogger, async () => [], selectedEpoch)
        // The epoch-scoped numeric total — this test's subject — is unchanged.
        assert.equal(aggregated.totalTokens, 123)
        assert.equal(aggregated.selectedEpoch, selectedEpoch)
        // `totalTools` is now the CERTIFIED ACTIVE managed-output count, not the retired flat
        // `manage.toolIds` mark. The removed `toolIds.add` scaffolding existed only to give this
        // sidecar "activity" for CP-ctx-053's `hasActivity` skip; the certified path skips
        // nothing, so `sessionCount` below carries that role and the exact active count is 0 for
        // an accounting-only fixture that seeds no output representation.
        assert.equal(aggregated.totalTools, 0)
        assert.ok(aggregated.sessionCount >= 1)

        // CP-ctx-053/054 additivity: a certifiable idle sidecar remains part of CP-ctx-054's
        // all-file partition, but contributes no selected-epoch numeric activity.
        const idle = createSessionState()
        idle.sessionId = `ses_c_stats_idle_${Math.random().toString(36).slice(2)}`
        assert.equal(await savePersistedSessionState(
            idle.sessionId,
            snapshotPersistedSessionState(idle),
            noopLogger,
            { raw: [] },
        ), true)
        const withIdle = await loadAllSessionStats(noopLogger, async () => [], selectedEpoch)
        assert.equal(withIdle.totalTokens, aggregated.totalTokens)
        assert.equal(withIdle.sessionCount, aggregated.sessionCount + 1)
        assert.equal(withIdle.unavailableSessionCount ?? 0, aggregated.unavailableSessionCount ?? 0)
    })
})

/**
 * CP-ctx-058 L1b-ii — each ingress prepares its dependencies before its synchronous region.
 *
 * These drive the REAL producers (`restoreFromPersistence`, `handleSweepCommand`) against a
 * registry whose engine is registered but NOT loaded, which is the only state in which an ingress
 * has anything to do. The load-bearing assertion in each is `synchronousFallbacks()` being empty:
 * the counts are correct either way, so a wrong implementation still returns usable numbers — what
 * distinguishes it is WHERE the work happened.
 */
describe("CP-ctx-058 L1b-ii - ingress preparation", () => {
async function lazyRegistry(opts: { failing?: boolean; routes?: Map<string, any> } = {}) {
    const selected = selectedCounter()
    const counts = { async: 0, sync: 0 }
    const reg = await createOrdinaryCounterRegistry({
        legacyCounter: LEGACY_BODY_COUNTER,
        logger: noopLogger,
        registrations: MODEL_REGISTRATIONS,
        ...(opts.routes ? { routes: opts.routes } : {}),
            profiles: [
                {
                    descriptor: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR,
                    load: async () => {
                        counts.async += 1
                        if (opts.failing) throw new Error("engine unreadable")
                        return selected
                    },
                    loadSync: () => {
                        counts.sync += 1
                        return selected
                    },
                },
            ],
        })
        return { reg, selected, counts }
    }

    /** Put a built state onto a registry whose engine is not loaded, as a cold process would. */
    function onRegistry(state: SessionState, reg: unknown): void {
        Object.defineProperty(state, "ordinaryCounters", {
            value: reg,
            writable: true,
            configurable: true,
            enumerable: false,
        })
    }

    /**
     * ⚠ S-2 — THE POSITIVE CONTROL EVERY CASE BELOW DEPENDS ON, AND WHICH NONE OF THEM SUPPLIED.
     *
     * The load-bearing assertion in each ingress case is `synchronousFallbacks()` being EMPTY, plus
     * `counts.sync === 0`. Both are satisfied just as well by an instrument that can never report a
     * fallback at all — `0 === 0` proves the ingress prepared only if a NON-zero result is reachable
     * through the same path. That is the degenerate-zero failure this CP's record has now named
     * four times, and it sat inside the one describe whose entire claim is "WHERE the work happened".
     *
     * So: reach a synchronous consumer with NO ingress having run, and show the counter moves.
     * `selectProfile` calls `prepareDependencySync(dependencyId, "selection")` when the profile has
     * no published counter (`registry.ts:534-536`), which loads through `loadSync`, publishes, and
     * pushes the record this asserts.
     *
     * ⚠ AND IT MUST USE THE REAL COUNTER SHAPE. Measured while building this: a hand-made stub
     * counter drives `counts.sync` to 1 and still leaves `synchronousFallbacks()` EMPTY, because
     * `validatePrepared` rejects it inside the try and the catch returns before the push
     * (`registry.ts:413-431`). A control built that way would have "passed" its loader assertion
     * while proving the opposite of what it claims about the log. `lazyRegistry` returns the real
     * `selectedCounter()`, so the publish path completes.
     */
    it("POSITIVE CONTROL: a consumer reached BEFORE its ingress records a real fallback", async () => {
        const { reg, selected, counts } = await lazyRegistry()
        assert.equal(reg.isPrepared(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR), false, "premise: unprepared")
        assert.equal(counts.sync, 0, "premise: the synchronous loader is untouched")
        assert.deepEqual(reg.synchronousFallbacks(), [], "premise: the log starts empty")

        // No ingress. A synchronous selection is the consumer that beats it.
        const counter = reg.resolvePreferred(IDENTITY)

        assert.equal(counts.sync, 1, "the synchronous path loaded the engine")
        assert.equal(counts.async, 0, "and did so WITHOUT the asynchronous ingress")
        assert.deepEqual(
            reg.synchronousFallbacks(),
            [{ dependencyId: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.assetId, surface: "selection" }],
            "THE DELTA IS NON-ZERO: the instrument reports a fallback when one truly happens",
        )
        // And it produced the REAL counter rather than degrading to legacy — without this the
        // record could be true while the selection silently lost its profile, which is the outcome
        // the stub above actually produced.
        assert.equal(counter, selected, "the fallback published the profile's own counter")
    })

    it("state restore prepares the persisted epoch's dependency before the epoch gate", async () => {
        // Persist using an EAGER registry, so the observable below is about the restore and not
        // about building the fixture.
        const { registry: eager } = await registry()
        const saved = acceptedState(eager)
        await savePersistedSessionState(
            saved.sessionId!,
            snapshotPersistedSessionState(saved),
            noopLogger,
            { raw: [] },
        )

        const { reg, counts } = await lazyRegistry()
        assert.equal(reg.isPrepared(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR), false)
        const restored = createSessionState(reg)
        restored.sessionId = saved.sessionId
        await restoreFromPersistence(restored, restored.sessionId!, noopLogger, [])

        assert.equal(counts.async, 1, "the restore ingress must prepare, asynchronously")
        assert.equal(counts.sync, 0, "and must do so before any synchronous consumer needs it")
        assert.deepEqual(reg.synchronousFallbacks(), [])
        assert.equal(reg.isPrepared(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR), true)
        // The epoch SURVIVED. Unprepared, `resolveEpochBodyCounter` would have returned null and
        // cleared it — and a cleared epoch is indistinguishable from ordinary fresh state.
        assert.equal(restored.ordinaryCounterEpoch, saved.ordinaryCounterEpoch)
    })

    it("sweep prepares the detached state's dependency before its synchronous region", async () => {
        const { registry: eager } = await registry()
        const state = acceptedState(eager)
        state.agentName = "test-agent"
        state.resolvedMode = "optimize"
        const { reg, counts } = await lazyRegistry()
        // Asserted BEFORE the ingress runs, and it is what makes this test discriminating: an
        // implementation that prepared everything at construction would satisfy every assertion
        // below while defeating the lifecycle entirely.
        assert.equal(reg.isPrepared(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR), false)
        onRegistry(state, reg)

        const user = {
            info: {
                id: "u1",
                sessionID: state.sessionId,
                role: "user",
                time: { created: 50 },
                agent: "test-agent",
                model: { providerID: "anthropic", modelID: "opus-alias" },
            },
            parts: [{ type: "text", text: "sweep" }],
        } as unknown as WithParts
        const reading = assistant(state, "a1", 100)
        reading.parts.unshift({
            type: "tool",
            id: "sweep-part",
            callID: "sweep-call",
            tool: "read",
            state: {
                status: "completed",
                input: {},
                output: "PERTURB swept body",
                time: { start: 1, end: 2 },
            },
        } as any)

        // Sweep can be a session's FIRST actual use, reaching counting through neither
        // `updateContextUsage` nor `preflightOverflowAccounting`.
        await handleSweepCommand({
            client: hostSessionClient([user, reading]),
            state,
            config: testConfig(),
            logger: noopLogger,
            sessionId: state.sessionId!,
            messages: [user, reading],
            args: ["1"],
            workingDirectory: "",
        } as any)

        assert.equal(counts.async, 1, "the sweep ingress must prepare, asynchronously")
        assert.equal(counts.sync, 0)
        assert.deepEqual(reg.synchronousFallbacks(), [])
        assert.equal(reg.isPrepared(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR), true)
    })

    it("F-C: prepares the counter the ACCEPTED READING will select, not only the outgoing model", async () => {
        // Astra's reproduction, reduced to its discriminating shape: a cold-restored session whose
        // epoch is legacy (preserved correctly) but whose SAVED READING is Opus, under an outgoing
        // GPT request. `observeReadingCurrency` re-runs `resolvePreferred` on the READING's
        // identity, so Opus becomes the next epoch — and neither `modelLimitsFor` (GPT, qualifying
        // nothing) nor the retained epoch (legacy) would have prepared it.
        //
        // The legacy epoch is what makes this discriminating: with an Opus epoch the descriptor
        // branch would prepare Opus anyway and the fix would be invisible.
        const { reg, counts } = await lazyRegistry()
        const state = createSessionState(reg)
        state.sessionId = `ses_fc_${Math.random().toString(36).slice(2)}`
        state.modelContextLimit = 1_000_000
        state.contextAwareness.usableCapacity = 1_000_000
        state.ordinaryCounterEpoch = null
        state.modelLimitsFor = {
            providerId: "openai",
            modelId: "gpt-5.6-sol",
            apiModelId: "gpt-5.6-sol",
        } as any
        state.acceptedReadingBinding = {
            sessionId: state.sessionId,
            reading: { messageId: "a1", stepFinishPartId: "a1-finish", timeCreated: 100 },
            identity: IDENTITY,
        } as any

        assert.equal(reg.isPrepared(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR), false)
        await prepareOrdinaryDependencies(state)

        // The reading-selected dependency is ready, prepared through the ASYNC path.
        assert.equal(counts.async, 1, "the accepted reading's dependency must be prepared")
        assert.equal(counts.sync, 0)
        assert.equal(reg.isPrepared(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR), true)

        // Now the real producer runs. Under the defect this is where the sync fallback fired.
        const reading = assistant(state, "a1", 100)
        const observed = observeReadingCurrency(state, [reading], selectProviderReading([reading])!)
        assert.ok(observed)
        assert.deepEqual(
            reg.synchronousFallbacks(),
            [],
            "the reading's counter must already be prepared when the epoch is determined",
        )
        assert.equal(counts.sync, 0)
    })

    /** A route that qualifies ITSELF — selection keys on (providerId, modelId) with no API identity. */
    const SELF_QUALIFIED_READING = {
        providerId: "anthropic",
        modelId: "opus-selfqual",
        apiModelId: null,
    }
    const SELF_QUALIFYING_ROUTES = new Map([
        [
            routeKey(SELF_QUALIFIED_READING.providerId, SELF_QUALIFIED_READING.modelId),
            {
                ...SELF_QUALIFIED_READING,
                corroboration: null,
                bodyProfileId: CLAUDE_UTOK_V5_OPUS_DESCRIPTOR.profileId,
                admission: "exact" as const,
                evidenceRef: "testing/model-tokenizers/cp-ctx-058/test-only-self-qualified.md",
            },
        ],
    ])

    function coldReadingState(reg: Parameters<typeof createSessionState>[0], tag: string): SessionState {
        const state = createSessionState(reg)
        state.sessionId = `ses_${tag}_${Math.random().toString(36).slice(2)}`
        state.modelContextLimit = 1_000_000
        state.contextAwareness.usableCapacity = 1_000_000
        // The three STORED sources are all empty, which is the whole point: only the raw reading
        // can name a modern profile here.
        state.ordinaryCounterEpoch = null
        state.acceptedReadingBinding = null
        state.ordinaryReadingIdentity = null
        state.modelLimitsFor = {
            providerId: "openai",
            modelId: "gpt-5.6-sol",
            apiModelId: "gpt-5.6-sol",
        } as any
        return state
    }

    it("F-E: prepares the profile the RAW READING selects, when no stored identity names it", async () => {
        // Astra's reproduction, reduced to its discriminating shape. F-C covered the accepted
        // reading's identity — a RECORDED fact. This is the case where nothing is recorded at
        // all: a cold session, an outgoing GPT request, and a historical Opus reading on a
        // self-qualifying route. `modelLimitsFor` is GPT and the other two sources are empty, so
        // preparation that examines only stored identities readies nothing, and selection then
        // builds the engine synchronously inside the accounting region.
        const { reg, counts } = await lazyRegistry({ routes: SELF_QUALIFYING_ROUTES })
        const state = coldReadingState(reg, "fe")
        const messages = [assistant(state, "a1", 100, 80_000, SELF_QUALIFIED_READING as any)]
        assert.equal(reg.isPrepared(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR), false)

        // EXACTLY the ingress call, including the selection both ingresses now pass.
        await prepareOrdinaryDependencies(state, selectProviderReading(messages))

        assert.equal(counts.async, 1, "the reading-selected dependency must be prepared")
        assert.equal(counts.sync, 0)
        assert.equal(reg.isPrepared(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR), true)

        // The real producer then runs with nothing left to load.
        const observed = observeReadingCurrency(state, messages, selectProviderReading(messages)!)
        assert.ok(observed)
        assert.deepEqual(reg.synchronousFallbacks(), [])
        assert.equal(counts.sync, 0)
    })

    it("CONTROL: with the route unqualified, the same shape loads NO engine and selects legacy", async () => {
        // The identical state with the route removed. Without this, the positive above would be
        // satisfied by a preparation that simply loaded everything it could reach — which is the
        // one thing A1 forbids.
        const { reg, counts } = await lazyRegistry()
        const state = coldReadingState(reg, "fe_ctl")
        const messages = [assistant(state, "a1", 100, 80_000, SELF_QUALIFIED_READING as any)]

        await prepareOrdinaryDependencies(state, selectProviderReading(messages))

        assert.equal(counts.async, 0, "nothing qualifies this reading, so no engine may load")
        assert.equal(counts.sync, 0)
        assert.equal(
            reg.selectPreferred(SELF_QUALIFIED_READING as any).counter.profileId,
            LEGACY_BODY_COUNTER.profileId,
        )
    })

    it("an ingress whose dependency FAILS degrades to the declared fallback and caches it", async () => {
        const { registry: eager } = await registry()
        const saved = acceptedState(eager)
        await savePersistedSessionState(
            saved.sessionId!,
            snapshotPersistedSessionState(saved),
            noopLogger,
            { raw: [] },
        )

        const { reg, counts } = await lazyRegistry({ failing: true })
        const restored = createSessionState(reg)
        restored.sessionId = saved.sessionId
        // The ingress must ABSORB the failure: a broken engine is a per-dependency admission
        // outcome, never an exception escaping a hook.
        await restoreFromPersistence(restored, restored.sessionId!, noopLogger, [])

        assert.equal(counts.async, 1)
        assert.equal(reg.isPrepared(CLAUDE_UTOK_V5_OPUS_DESCRIPTOR), false)
        const selection = reg.selectPreferred(IDENTITY)
        assert.equal(selection.fallbackCause, "engine-unavailable")
        assert.equal(selection.counter.profileId, LEGACY_BODY_COUNTER.profileId)
        // Cached, not retried — including by the selection just made.
        assert.equal(counts.async, 1, "a recorded failure must not be retried per count")
        assert.equal(counts.sync, 0, "a failed dependency must not fall through to the sync path")
    })
})

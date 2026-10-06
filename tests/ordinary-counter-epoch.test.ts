import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
    buildOrdinaryCounterEpoch,
    MODEL_REGISTRATIONS,
    classifyOrdinaryEpochRelation,
    isUnadmittedRegisteredModel,
    isValidOrdinaryCounterEpoch,
    LEGACY_ALGORITHM_REVISION,
    LEGACY_ASSET_ID,
    LEGACY_BODY_PROFILE_ID,
    LEGACY_STATS_EPOCH,
    LEGACY_STRUCTURE_REVISION,
    NO_BRIDGE_REVISION,
    ORDINARY_EPOCH_MEMBER_MAX_BYTES,
    ORDINARY_EPOCH_PREFIX,
    logOrdinaryEpochObservation,
    parseOrdinaryCounterEpoch,
    prepareStatsForPositiveCredit,
    rekeyOrdinaryEpochState,
    requestMatchesOrdinaryReading,
} from "../lib/state/ordinary-counter-epoch.js"
import { observeReadingCurrency } from "../lib/state/reading-provenance.js"
import { selectProviderReading } from "../lib/messages/sync.js"
import { createTestSessionState } from "./ordinary-epoch-fixture.js"
import { resetSessionState } from "../lib/state/state.js"
import { resetOnCompaction } from "../lib/state/utils.js"

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

const exact = (modelId = "opus-alias", apiModelId = "claude-opus-5") => ({
    providerId: "anthropic",
    modelId,
    apiModelId,
})

describe("CP-ctx-053 Phase A — canonical ordinary counter epoch", () => {
    it("renders the exact seven-member historical incumbent vector without relabelling", () => {
        const epoch = buildOrdinaryCounterEpoch(exact(), undefined, LEGACY_STRUCTURE_REVISION)
        assert.equal(
            epoch,
            ORDINARY_EPOCH_PREFIX +
                JSON.stringify([
                    "anthropic",
                    "api:claude-opus-5",
                    LEGACY_BODY_PROFILE_ID,
                    LEGACY_ALGORITHM_REVISION,
                    LEGACY_ASSET_ID,
                    LEGACY_STRUCTURE_REVISION,
                    NO_BRIDGE_REVISION,
                ]),
        )
        assert.deepEqual(parseOrdinaryCounterEpoch(epoch), {
            providerId: "anthropic",
            modelIdentity: "api:claude-opus-5",
            bodyProfileId: LEGACY_BODY_PROFILE_ID,
            algorithmRevision: LEGACY_ALGORITHM_REVISION,
            assetId: LEGACY_ASSET_ID,
            structureRevision: LEGACY_STRUCTURE_REVISION,
            bridgeRevision: NO_BRIDGE_REVISION,
        })
    })

    it("round-trips delimiters, quotes, Unicode, exact and unresolved identities", () => {
        for (const identity of [
            { providerId: 'provider/"雪', modelId: 'alias:/"β', apiModelId: null },
            { providerId: 'provider/"雪', modelId: "ignored-alias", apiModelId: 'api:/"β' },
        ]) {
            const epoch = buildOrdinaryCounterEpoch(identity)
            assert.ok(epoch)
            assert.equal(isValidOrdinaryCounterEpoch(epoch), true)
            assert.ok(parseOrdinaryCounterEpoch(epoch)?.modelIdentity.includes('/"β'))
        }
    })

    it("rejects malformed, alternate-whitespace, invalid-tag, and over-bound values", () => {
        const valid = buildOrdinaryCounterEpoch(exact())!
        assert.equal(parseOrdinaryCounterEpoch(valid.replace("[", "[ ")), null)
        assert.equal(parseOrdinaryCounterEpoch(valid.replace("api:", "model:")), null)
        assert.equal(parseOrdinaryCounterEpoch(ORDINARY_EPOCH_PREFIX + "not-json"), null)
        assert.equal(
            buildOrdinaryCounterEpoch({
                providerId: "p".repeat(ORDINARY_EPOCH_MEMBER_MAX_BYTES + 1),
                modelId: "m",
                apiModelId: null,
            }),
            null,
        )
    })

    it("changes when any governed component changes", () => {
        const base = [
            "anthropic",
            "api:claude-opus-5",
            LEGACY_BODY_PROFILE_ID,
            LEGACY_ALGORITHM_REVISION,
            LEGACY_ASSET_ID,
            LEGACY_STRUCTURE_REVISION,
            NO_BRIDGE_REVISION,
        ]
        const epochs = base.map((_, index) => {
            const changed = [...base]
            changed[index] += "-changed"
            const value = ORDINARY_EPOCH_PREFIX + JSON.stringify(changed)
            assert.ok(parseOrdinaryCounterEpoch(value), `member ${index} remains valid`)
            return value
        })
        assert.equal(new Set([ORDINARY_EPOCH_PREFIX + JSON.stringify(base), ...epochs]).size, 8)
    })

    it("recomputes the incumbent lock-closure digest from the two pinned records", () => {
        const lock = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8"))
        const packages = lock.packages
        const closure = [
            [
                "@anthropic-ai/tokenizer",
                packages["node_modules/@anthropic-ai/tokenizer"].version,
                packages["node_modules/@anthropic-ai/tokenizer"].integrity,
            ],
            [
                "tiktoken",
                packages["node_modules/tiktoken"].version,
                packages["node_modules/tiktoken"].integrity,
            ],
        ]
        const digest = createHash("sha256").update(JSON.stringify(closure), "utf8").digest("hex")
        assert.equal(LEGACY_ASSET_ID, `lock-closure-sha256:${digest}`)
    })
})

describe("CP-ctx-053 Phase A — exact admission and relation classification", () => {
    // SUPERSEDED DUTY: "separates one exact validated profile from the two exact provisional IDs"
    // asserted the retired two-value `ClaudeProfileState`. CP-ctx-058 A1 replaces it with the
    // four-value admission, and the helper generalizes from "provisional AND Anthropic" to
    // "registered by a corroborating provider AND carrying no admitted profile". The separation
    // being tested is the same one; only its vocabulary and its reach changed.
    it("separates the two admitted profiles from the one registered-but-unadmitted ID", () => {
        // SUPERSEDED COUNT, SAME SEPARATION. This read "the one admitted profile ... the two
        // registered-but-unadmitted IDs"; L2b admits Sonnet on its own conformance evidence, so
        // the split is two and one. The duty is unchanged — `isUnadmittedRegisteredModel` must
        // track the registration table rather than a spelling — and the negative rows at the end
        // are what stop it degenerating into "returns false for everything".
        const admitted = {
            "claude-opus-5": {
                bodyProfileId: "claudeUtokV5Opus",
                evidenceRef:
                    "testing/model-tokenizers/cp-ctx-058/results/opus-profile2-conformance.json",
            },
            "claude-sonnet-5": {
                bodyProfileId: "claudeUtokV5Sonnet",
                evidenceRef:
                    "testing/model-tokenizers/cp-ctx-058/results/sonnet-profile3-conformance.json",
            },
        } as const
        for (const [apiModelId, expected] of Object.entries(admitted)) {
            assert.equal(isUnadmittedRegisteredModel(exact("alias", apiModelId)), false, apiModelId)
            assert.deepEqual(MODEL_REGISTRATIONS.get(apiModelId), {
                apiModelId,
                admission: "exact",
                ...expected,
            })
        }
        // Two rules over ONE artifact: distinct profiles, and distinct evidence for each.
        assert.notEqual(
            admitted["claude-opus-5"].bodyProfileId,
            admitted["claude-sonnet-5"].bodyProfileId,
        )
        assert.notEqual(
            admitted["claude-opus-5"].evidenceRef,
            admitted["claude-sonnet-5"].evidenceRef,
        )

        // CP-ctx-058 L7 - FABLE IS NOW ADMITTED, and it pins a principle the two rows above cannot.
        // Opus and Sonnet differ in BOTH profile and evidence, so they cannot show which of the two
        // carries a qualification. Fable selects the SAME family-2 profile as Opus while naming its
        // OWN evidence, so it separates them: sharing a rule is a finding, sharing an evidence
        // reference would be inheritance, and this table admits on evidence.
        const fable = MODEL_REGISTRATIONS.get("claude-fable-5-1")
        assert.deepEqual(fable, {
            apiModelId: "claude-fable-5-1",
            admission: "exact",
            bodyProfileId: "claudeUtokV5Opus",
            evidenceRef: "testing/model-tokenizers/cp-ctx-058/results/fable-5-1-shared-core.json",
        })
        assert.equal(
            (fable as { bodyProfileId: string }).bodyProfileId,
            admitted["claude-opus-5"].bodyProfileId,
            "Fable counts by the Opus rule - that is what `exact` on this profile means",
        )
        assert.notEqual(
            (fable as { evidenceRef: string }).evidenceRef,
            admitted["claude-opus-5"].evidenceRef,
            "...and is admitted on its OWN campaign, never on Opus's",
        )

        // ⚠ NO REGISTERED-BUT-UNADMITTED ID REMAINS. All three registrations are now `exact`, so
        // `isUnadmittedRegisteredModel` cannot return true for anything the product ships, and the
        // `unadmitted-model-profile` limb it guards (see the warning case below) has no live
        // subject. The function and that limb are NOT dead: the next model onboarded lands there on
        // the day it is registered and before its campaign completes, which is precisely the state
        // Fable occupied from L2b until L7. Left uncovered DELIBERATELY rather than covered by
        // giving product code a test-only registrations parameter - a seam that exists only so a
        // fixture can manufacture a specimen is a worse trade than a named gap. Reported to the
        // caller as a finding of this landing.
        //
        // Fable therefore MOVES to the false list, and it is the interesting member: it answers
        // false because it is ADMITTED, where the others answer false because they are unregistered
        // or uncorroborated. That is the discrimination the function exists to make.
        for (const identity of [
            exact("alias", "claude-fable-5-1"),
            exact("alias", "claude-sonnet-5.1"),
            exact("alias", "claude-fable-5"),
            exact("alias", "claude-future-6"),
            { ...exact(), providerId: "wrong-provider" },
        ]) {
            assert.equal(isUnadmittedRegisteredModel(identity), false)
        }
    })

    it("uses provider/API identity rather than alias or model limits", () => {
        const first = exact("opus-4-5-thinking")
        const second = exact("opus-4-5-thinking-max")
        assert.equal(buildOrdinaryCounterEpoch(first), buildOrdinaryCounterEpoch(second))
        assert.equal(requestMatchesOrdinaryReading(first, second), true)
        assert.equal(
            requestMatchesOrdinaryReading({ ...first, providerId: "other" }, second),
            false,
        )
    })

    it("retains bound exact knowledge when a same-tuple request observation loses API metadata", () => {
        const previous = exact()
        const state = createTestSessionState()
        state.sessionId = "ses_bound"
        state.modelLimitsFor = { ...previous, apiModelId: null }
        state.ordinaryCounterEpoch = buildOrdinaryCounterEpoch(previous)
        state.acceptedReadingBinding = {
            sessionId: state.sessionId,
            reading: { messageId: "a1", timeCreated: 100 },
            identity: previous,
        }
        const messages: any[] = [
            {
                info: {
                    id: "a1",
                    role: "assistant",
                    time: { created: 100 },
                    providerID: previous.providerId,
                    modelID: previous.modelId,
                    tokens: { output: 1 },
                },
                parts: [],
            },
        ]
        const resolved = observeReadingCurrency(
            state,
            messages,
            selectProviderReading(messages)!,
        )!.identity

        assert.deepEqual(resolved, previous)
        assert.equal(
            classifyOrdinaryEpochRelation(
                buildOrdinaryCounterEpoch(previous),
                buildOrdinaryCounterEpoch(resolved!)!,
                resolved!,
            ),
            "same",
        )
    })

    it("distinguishes unresolved and unadmitted declared-fallback warning reasons", () => {
        const warnings: Array<{ message: string; details: any }> = []
        const logger = {
            debug() {},
            warn(message: string, details: unknown) {
                warnings.push({ message, details })
            },
        }
        const unresolved = { providerId: "anthropic", modelId: "opus-alias", apiModelId: null }
        const validated = exact()
        // SUPERSEDED SUBJECT, THIRD TIME - AND THE SUBJECT HAS RUN OUT. This used `claude-sonnet-5`
        // until L2b admitted it, then `claude-fable-5-1` until L7 admitted that too. With every
        // shipped registration now `exact`, NO identity can reach the `unadmitted-model-profile`
        // limb through the real table: `logOrdinaryEpochObservation` calls
        // `isUnadmittedRegisteredModel` live and consults the module-level registrations, and the
        // `counterEpoch` passed in is only echoed into the payload - it cannot steer the branch. So
        // the limb is not reachable by a hand-built epoch either.
        //
        // The case is KEPT and re-aimed rather than deleted, because what it can still prove is
        // worth pinning: the `unresolved-api-model-id` limb is unchanged, and a now-ADMITTED model
        // on the identical path is SILENT. That silence is the L7 change observed from the logging
        // surface, and it would fail loudly if the promotion were ever reverted without updating
        // this suite.
        const nowAdmitted = exact("fable-alias", "claude-fable-5-1")

        logOrdinaryEpochObservation(logger, {
            source: "ordinary-accounting",
            relation: "unestablished",
            requestMismatch: false,
            identity: unresolved,
            counterEpoch: buildOrdinaryCounterEpoch(unresolved)!,
        })
        logOrdinaryEpochObservation(logger, {
            source: "ordinary-accounting",
            relation: "transition",
            requestMismatch: false,
            identity: validated,
            counterEpoch: buildOrdinaryCounterEpoch(validated)!,
        })
        logOrdinaryEpochObservation(logger, {
            source: "ordinary-accounting",
            relation: "transition",
            requestMismatch: false,
            identity: nowAdmitted,
            counterEpoch: buildOrdinaryCounterEpoch(nowAdmitted)!,
        })

        // ONE warning, not two. The third observation above is an admitted model on the same
        // relation and the same path, and it contributes NOTHING here - that absence is the
        // assertion. Before L7 this array carried a second `unadmitted-model-profile` entry.
        assert.deepEqual(
            warnings.map(({ message, details }) => ({ message, reason: details.reason })),
            [
                {
                    message: "Ordinary accounting is using the declared fallback counter",
                    reason: "unresolved-api-model-id",
                },
            ],
        )
    })

    it("distinguishes same, unresolved-to-exact refinement, and true transition", () => {
        const unresolvedIdentity = {
            providerId: "anthropic",
            modelId: "opus-alias",
            apiModelId: null,
        }
        const unresolved = buildOrdinaryCounterEpoch(unresolvedIdentity)!
        const resolvedIdentity = exact()
        const resolved = buildOrdinaryCounterEpoch(resolvedIdentity)!
        assert.equal(classifyOrdinaryEpochRelation(resolved, resolved, resolvedIdentity), "same")
        assert.equal(
            classifyOrdinaryEpochRelation(unresolved, resolved, resolvedIdentity, true),
            "refinement",
        )
        assert.equal(
            classifyOrdinaryEpochRelation(unresolved, resolved, resolvedIdentity),
            "transition",
        )
        assert.equal(
            classifyOrdinaryEpochRelation(resolved, unresolved, unresolvedIdentity, true),
            "transition",
        )
        assert.equal(
            classifyOrdinaryEpochRelation(
                resolved,
                buildOrdinaryCounterEpoch(exact("x", "other"))!,
                exact("x", "other"),
            ),
            "transition",
        )
        assert.equal(
            classifyOrdinaryEpochRelation(null, resolved, resolvedIdentity),
            "unestablished",
        )
    })

    it("rekeys only matching stats and operation metadata without changing operation identity", () => {
        const state = createTestSessionState()
        const from = state.ordinaryCounterEpoch!
        const to = buildOrdinaryCounterEpoch(exact())!
        const op: any = {
            seq: 9,
            tool: "prune",
            callIDs: ["call-1"],
            plannedDelta: 123,
            counterEpoch: from,
            authoredKey: {
                assistantMessageId: "a1",
                assistantPartIndex: 2,
                assistantPartId: "p2",
                invocationCallId: "invoke-1",
            },
            origins: new Map(),
        }
        const sameMessageCompress: any = {
            seq: 10,
            tool: "compress",
            startId: "msg0001",
            endId: "msg0002",
            topic: "same message",
            summary: "summary",
            preserve: [],
            replace: [],
            plannedDelta: 321,
            counterEpoch: from,
            authoredKey: {
                assistantMessageId: "a1",
                assistantPartIndex: 3,
                assistantPartId: "p3",
                invocationCallId: "invoke-2",
            },
            origins: new Map(),
        }
        state.stagedOps = [op, sameMessageCompress]
        state.stats.counterEpoch = from
        state.stats.totalManageTokens = 77
        const before = state.stagedOps.map(({ counterEpoch: _epoch, ...rest }: any) =>
            structuredClone(rest),
        )

        rekeyOrdinaryEpochState(state, from, to)

        assert.equal(state.ordinaryCounterEpoch, to)
        assert.equal(state.stats.counterEpoch, to)
        assert.equal(state.stats.totalManageTokens, 77)
        assert.deepEqual(
            state.stagedOps.map(({ counterEpoch: _epoch, ...rest }: any) => structuredClone(rest)),
            before,
        )
        assert.deepEqual(
            state.stagedOps.map((operation) => operation.counterEpoch),
            [to, to],
        )
        assert.deepEqual(
            state.stagedOps.map((operation) =>
                operation.authoredKey && "invocationCallId" in operation.authoredKey
                    ? operation.authoredKey.invocationCallId
                    : null,
            ),
            ["invoke-1", "invoke-2"],
        )
    })
})

describe("CP-ctx-053 Phase A — positive-credit stats guard", () => {
    it("does not erase legacy totals on zero credit", () => {
        const state = createTestSessionState()
        state.stats.counterEpoch = LEGACY_STATS_EPOCH
        state.stats.manageTokenCounter = 5
        state.stats.totalManageTokens = 90
        assert.equal(prepareStatsForPositiveCredit(state, 0), false)
        assert.deepEqual(state.stats, {
            counterEpoch: LEGACY_STATS_EPOCH,
            manageTokenCounter: 5,
            totalManageTokens: 90,
        })
    })

    it("resets a non-equivalent group before positive credit and preserves a matching group", () => {
        const state = createTestSessionState()
        state.stats.counterEpoch = LEGACY_STATS_EPOCH
        state.stats.manageTokenCounter = 5
        state.stats.totalManageTokens = 90
        assert.equal(prepareStatsForPositiveCredit(state, 1), true)
        assert.deepEqual(state.stats, {
            counterEpoch: state.ordinaryCounterEpoch!,
            manageTokenCounter: 0,
            totalManageTokens: 0,
        })
        state.stats.totalManageTokens = 11
        assert.equal(prepareStatsForPositiveCredit(state, 1), false)
        assert.equal(state.stats.totalManageTokens, 11)
    })
})

describe("CP-ctx-053 Phase A — epoch lifecycle boundaries", () => {
    it("compaction retains the accepted currency while whole-session reset clears it", () => {
        const state = createTestSessionState()
        const epoch = state.ordinaryCounterEpoch
        const reading = structuredClone(state.ordinaryReadingIdentity)
        state.modelLimitsFor = {
            providerId: "anthropic",
            modelId: "request-alias",
            apiModelId: "claude-opus-5",
        }

        resetOnCompaction(state)
        assert.equal(state.ordinaryCounterEpoch, epoch)
        assert.deepEqual(state.ordinaryReadingIdentity, reading)
        assert.equal(state.modelLimitsFor.apiModelId, "claude-opus-5")

        resetSessionState(state)
        assert.equal(state.ordinaryCounterEpoch, null)
        assert.equal(state.ordinaryReadingIdentity, null)
        assert.equal(state.modelLimitsFor, null)
        assert.equal(state.stats.counterEpoch, undefined)
    })
})

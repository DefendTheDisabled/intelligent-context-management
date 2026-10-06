import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { isNativelyCompacted } from "../lib/shared-utils.js"
import { applyQueueOnOverflowPreflight } from "../lib/hooks.js"
import { computeReconciliation } from "../lib/messages/sync.js"
import { stepChronology, countSteps } from "../lib/state/utils.js"
import { estimatePostAnchorGrowth } from "../lib/state/post-management-baseline.js"
import { syncToolCache } from "../lib/state/tool-cache.js"
import { buildToolIdList } from "../lib/messages/utils.js"
import { applyOverflowProtection, projectOverflow } from "../lib/messages/overflow-protection.js"
import { analyzeTokens } from "../lib/commands/context.js"
import { applyManagement, deriveCurrentCompressionSnapshot } from "../lib/messages/apply-management.js"
import { computeJournalReconciliation } from "../lib/messages/journal-reconciliation.js"
import { buildManagementActiveView, buildAsyncRegionContext } from "../lib/messages/target-classification.js"
import { stageOperation } from "../lib/state/staged-queue.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"
import { resolveOverflowTokenCounter } from "../lib/token-utils.js"
import type { WithParts } from "../lib/state/types.js"
import {
    createTestSessionState as createSessionState,
    establishTestAcceptedReading,
    TEST_ORDINARY_CURRENCY,
} from "./ordinary-epoch-fixture.js"

/**
 * CP-ctx-051 §11.5/§11.6 — consumer-discrimination coverage.
 *
 * COA-2 splits one conflated predicate into two separately-addressable questions:
 *
 *     isNativelyCompacted(state, message)        — reads ONLY message.info.time.created <
 *                                                    state.lastCompaction.
 *     isMessageOutsideModelView(state, message,
 *         compressionOmittedMessageIds)          — isNativelyCompacted(...) OR
 *                                                    compressionOmittedMessageIds.has(id).
 *
 * §11.5 requires tests that make the two predicates OBSERVABLY DISAGREE, and requires that
 * substituting the wrong predicate class (or a stale/empty flat set) for the correct one flips
 * at least one test's result per named consumer family — not merely a source-string check.
 *
 * SHARED FIXTURE SHAPE used throughout: a `nativeOnly` message created BEFORE
 * `state.lastCompaction` (excluded on the native axis alone, regardless of any supplied set),
 * and a `journalOnly` message created AFTER `state.lastCompaction` (excluded ONLY when its id
 * is present in the caller-supplied `compressionOmittedMessageIds`). Passing an EMPTY set where
 * the real one belongs is the "wrong predicate class" mutation every test below discriminates:
 * it is exactly what an implementation regressed to reading only `isNativelyCompacted` (or a
 * stale/retired flat cache) would produce.
 *
 * SCOPE NOTE: fork-era controls under §11.5 ("Fork-era controls, and why they need a literal
 * expected floor") are Lane D's territory (fork semantics), not this Lane C pass, and are not
 * addressed here. Of the 5 required disagreement modes, this suite directly exercises
 * "compression-omitted but not natively compacted", "natively compacted but not
 * journal-omitted", "replay-restored after exact undo" (family 7), and "exact source restored
 * by suppression" (family 6). "Legacy-floor source retained by suppression" is NOT separately
 * tested here — an honest scope limit, not an oversight; see the final report.
 */

function noopLogger(): any {
    const l: any = { debug() {}, info() {}, warn() {}, error() {}, async saveContext() {} }
    l.forSession = () => l
    return l
}

const config = (): any => deepCloneConfig(defaultConfig)

/** Minimal EnrolledContextAwarenessPolicy — every field `computeReconciliation` is known to read. */
function policy(): any {
    return {
        configuredMode: "cyclic",
        accumulationInterval: { cyclic: 50_000, optimize: 175_000 },
        thresholds: { advisory: 80, managementPhase: 90, critical: 96 },
    }
}

function textPart(id: string, messageID: string, text: string): any {
    return { id, sessionID: "ses_disc", messageID, type: "text", text }
}

function toolPart(callID: string, tool = "bash"): any {
    return { id: `prt_${callID}`, type: "tool", callID, tool, state: { status: "completed", input: {}, output: "ok" } }
}

/** `extra` may carry `tokens` for an assistant "reading", or nothing for a plain message. */
function msg(id: string, role: "user" | "assistant", created: number, parts: any[] = [], extra: any = {}): WithParts {
    return {
        info: {
            id,
            sessionID: "ses_disc",
            role,
            time: { created },
            ...(role === "user" ? { agent: "build", model: { providerID: "anthropic", modelID: "claude-opus-5" } } : {}),
            ...extra,
        },
        parts,
    } as any
}

// ============================================================================
// Family 1: accounting — computeReconciliation (CP-ctx-051 §4.4 boundary 1)
// ============================================================================

describe("FAMILY accounting — computeReconciliation", () => {
    it("the baseline growth diagnostic charges a journal-omitted post-anchor message only when its id is in the supplied set", () => {
        const state: any = createSessionState()
        state.lastCompaction = 500
        state.outputAuthority.legacyCompressedMessageIds = ["journalOnly"]
        state.modelContextLimit = 1_000_000
        state.contextAwareness.usableCapacity = 900_000
        const anchorCreatedAt = 400
        state.contextAwareness.postManagementBaseline = {
            active: true,
            anchorMessageId: "anchor",
            anchorCreatedAt,
            baselineTokenCount: 10_000,
            baselineUsagePct: 1,
            overflowReasoningCarry: 0,
        }
        const BODY = "restored content ".repeat(2000)

        const anchor = msg("anchor", "assistant", anchorCreatedAt, [textPart("prt_anchor", "anchor", "anchor body")])
        // journalOnly: created AFTER lastCompaction (500) -> NOT natively compacted.
        const journalOnly = msg("journalOnly", "assistant", 5000, [textPart("prt_jo", "journalOnly", BODY)])
        const reading = msg("reading", "assistant", 6000, [], {
            tokens: { input: 50_000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
        })
        const messages = [anchor, journalOnly, reading]

        assert.equal(isNativelyCompacted(state, journalOnly), false, "precondition: journalOnly is not native")

        const run = (compressionOmittedMessageIds: ReadonlySet<string>) =>
            computeReconciliation({
                state,
                config: config(),
                policy: policy(),
                messages,
                compressionOmittedMessageIds,
                isNewTurn: false,
                ordinaryCurrency: TEST_ORDINARY_CURRENCY,
            }) as any

        const withWrongEmptySet = run(new Set<string>())
        const withCorrectSet = run(new Set(["journalOnly"]))

        assert.equal(withWrongEmptySet.readingUsable, true, "precondition: a reading was found")
        assert.equal(withCorrectSet.readingUsable, true, "precondition: a reading was found")
        assert.ok(
            withCorrectSet.diagnostics.baseline!.growth < 20,
            "with the correct set, the only counted post-anchor message is journal-omitted, so " +
                "growth should be near zero (small residual token-estimation overhead for the " +
                "empty-content reading message is expected and harmless)",
        )
        assert.ok(
            withWrongEmptySet.diagnostics.baseline!.growth >
                withCorrectSet.diagnostics.baseline!.growth + 100,
            "omitting journalOnly from the supplied set (the wrong predicate class — as if only " +
                "isNativelyCompacted mattered) must inflate growth by counting content the current " +
                "compression view actually excludes. MUTATION THAT KILLS THIS TEST: any change " +
                "making estimatePostAnchorGrowth (called from computeReconciliation's baseline " +
                "branch) ignore compressionOmittedMessageIds, or read a different/stale set.",
        )
    })
})

// ============================================================================
// Family 2: chronology/growth — stepChronology, countSteps, estimatePostAnchorGrowth
// ============================================================================

describe("FAMILY chronology/growth — stepChronology, countSteps, estimatePostAnchorGrowth", () => {
    it("stepChronology and countSteps skip a journal-omitted message's step only when its id is in the supplied set", () => {
        const state: any = createSessionState()
        state.lastCompaction = 500

        const nativeOnly = msg("nativeOnly", "assistant", 100, [{ type: "step-start" }])
        const journalOnly = msg("journalOnly", "assistant", 900, [{ type: "step-start" }])
        const messages = [nativeOnly, journalOnly]

        assert.equal(isNativelyCompacted(state, nativeOnly), true, "precondition: nativeOnly is native")
        assert.equal(isNativelyCompacted(state, journalOnly), false, "precondition: journalOnly is not native")

        const withCorrectSet = stepChronology(state, messages, new Set(["journalOnly"]))
        const withWrongEmptySet = stepChronology(state, messages, new Set<string>())

        assert.equal(withCorrectSet.total, 0, "both steps excluded: one native, one journal-omitted")
        assert.equal(
            withWrongEmptySet.total,
            1,
            "with journalOnly absent from the set (wrong predicate class), its step-start is " +
                "wrongly counted — only the native message stays excluded. MUTATION THAT KILLS " +
                "THIS TEST: stepChronology ignoring its compressionOmittedMessageIds parameter, " +
                "or substituting isNativelyCompacted alone for isMessageOutsideModelView.",
        )
        assert.equal(countSteps(state, messages, new Set<string>()), withWrongEmptySet.total)
        assert.equal(countSteps(state, messages, new Set(["journalOnly"])), withCorrectSet.total)
    })

    it("estimatePostAnchorGrowth excludes a journal-omitted post-anchor message only when its id is in the supplied set", () => {
        const state: any = createSessionState()
        state.lastCompaction = 500
        const baseline: any = { anchorCreatedAt: 400 }
        const BODY = "growth content ".repeat(500)

        const nativeOnly = msg("nativeOnly", "assistant", 450, [textPart("prt_no", "nativeOnly", BODY)])
        const journalOnly = msg("journalOnly", "assistant", 900, [textPart("prt_jo", "journalOnly", BODY)])
        const messages = [nativeOnly, journalOnly]

        const withCorrectSet = estimatePostAnchorGrowth(state, messages, baseline, new Set(["journalOnly"]))
        const withWrongEmptySet = estimatePostAnchorGrowth(state, messages, baseline, new Set<string>())

        assert.equal(withCorrectSet, 0, "nativeOnly is natively compacted; journalOnly is excluded by the set")
        assert.ok(
            withWrongEmptySet > withCorrectSet,
            "with journalOnly absent from the set (wrong predicate class), its body is wrongly " +
                "charged as post-anchor growth. MUTATION THAT KILLS THIS TEST: replacing the " +
                "isMessageOutsideModelView(state, msg, compressionOmittedMessageIds) call inside " +
                "estimatePostAnchorGrowth with isNativelyCompacted(state, msg) alone.",
        )
    })
})

// ============================================================================
// Family 3: tool cache/tool-ID list — syncToolCache, buildToolIdList
// ============================================================================

describe("FAMILY tool cache/tool-ID list — syncToolCache, buildToolIdList", () => {
    it("both skip a journal-omitted message's tool only when its id is in the supplied set", () => {
        const nativeOnly = msg("nativeOnly", "assistant", 100, [toolPart("call_native")])
        const journalOnly = msg("journalOnly", "assistant", 900, [toolPart("call_journal")])
        const messages = [nativeOnly, journalOnly]
        const cfg = config()
        // Disable step protection so recency alone cannot explain either tool's presence/absence
        // — the ONLY variable under test is the model-view membership check.
        cfg.contextAwareness.stepProtection = 0

        const wrongState: any = createSessionState()
        wrongState.lastCompaction = 500
        syncToolCache(wrongState, cfg, noopLogger(), messages, new Set<string>())
        assert.equal(wrongState.toolParameters.has("call_native"), false, "native tool never cached")
        assert.equal(
            wrongState.toolParameters.has("call_journal"),
            true,
            "with journalOnly absent from the set (wrong predicate class), its tool call is " +
                "wrongly cached. MUTATION THAT KILLS THIS TEST: syncToolCache substituting " +
                "isNativelyCompacted for isMessageOutsideModelView, or ignoring the set.",
        )

        const correctState: any = createSessionState()
        correctState.lastCompaction = 500
        syncToolCache(correctState, cfg, noopLogger(), messages, new Set(["journalOnly"]))
        assert.equal(correctState.toolParameters.has("call_journal"), false, "correctly excluded with the real set")

        const idsWrong = buildToolIdList(wrongState, messages, noopLogger(), new Set<string>())
        const idsCorrect = buildToolIdList(correctState, messages, noopLogger(), new Set(["journalOnly"]))
        assert.ok(idsWrong.includes("call_journal"), "buildToolIdList: wrong set includes the journal tool")
        assert.ok(
            !idsCorrect.includes("call_journal"),
            "buildToolIdList: with the correct set journalOnly's tool is excluded. MUTATION THAT " +
                "KILLS THIS TEST: buildToolIdList ignoring compressionOmittedMessageIds.",
        )
    })
})

// ============================================================================
// Family 4: overflow preflight AND final overflow — projectOverflow (dual-call-site, §4.5)
// ============================================================================

describe("FAMILY overflow preflight AND final overflow — projectOverflow", () => {
    it("projectOverflow — the SAME function consumed by preflight (boundary 1) and, via applyOverflowProtection, by final overflow (boundary 4) — charges a journal-omitted message only when it is absent from the supplied set", () => {
        const state: any = createSessionState()
        state.lastCompaction = 500
        state.modelContextLimit = 1_000_000
        state.contextAwareness.lastTokenCount = 10_000
        const cfg = config()
        cfg.contextAwareness.overflowProtection = { enabled: true }

        const BODY = "overflow content ".repeat(3000)
        const reading = msg("reading", "assistant", 100, [], {
            tokens: { input: 10_000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
        })
        const journalOnly = msg("journalOnly", "assistant", 900, [textPart("prt_jo", "journalOnly", BODY)])
        const messages = [reading, journalOnly]

        const wrong = projectOverflow(state, cfg, messages, new Set<string>())
        const correct = projectOverflow(state, cfg, messages, new Set(["journalOnly"]))

        assert.ok(wrong && correct, "precondition: overflow protection is enabled; both projections resolve")
        assert.ok(
            wrong!.projected > correct!.projected,
            "omitting journalOnly from the supplied set (wrong predicate class) inflates the " +
                "projection by counting content the current compression view actually excludes. " +
                "This is the exact defect §4.4 point 5 forbids: a caller reusing a stale/wrong " +
                "set at either boundary over-projects and can trigger overflow spuriously (or, " +
                "in the opposite direction if the roles were reversed, under-project and miss a " +
                "genuine one). MUTATION THAT KILLS THIS TEST: projectOverflow's internal " +
                "estimatePostReadingGrowthForOverflow substituting isNativelyCompacted for " +
                "isMessageOutsideModelView.",
        )
    })
})

// ============================================================================
// Family 5: commands' command-local derived views — analyzeTokens (§11.5 command controls)
// ============================================================================

describe("FAMILY commands' command-local derived views — analyzeTokens", () => {
    it("analyzeTokens' own compression-view derivation changes the reported breakdown once a real compress-journal record omits a message", () => {
        const state: any = createSessionState()
        const BODY = "command view content ".repeat(500)
        // USER role, deliberately: analyzeTokens computes `assistant` as a RESIDUAL
        // (total - system - user - tools), never by directly scanning assistant text, so a
        // compressed ASSISTANT text message would not move any directly-scanned category and
        // this test would pass vacuously. `user` IS a directly-scanned category
        // (userTextParts), which is what makes the compression view's effect observable here.
        const omitted = msg("omitted", "user", 900, [textPart("prt_om", "omitted", BODY)])
        const reading = msg(
            "reading",
            "assistant",
            1000,
            [
                {
                    id: "prt_commit",
                    type: "tool",
                    callID: "call_commit",
                    tool: "compress",
                    state: { status: "completed", output: "ok" },
                },
            ],
            { tokens: { input: 5000, output: 50, reasoning: 0, cache: { read: 0, write: 0 } } },
        )
        const messages = [omitted, reading]

        // BEFORE: no compress journal at all — analyzeTokens derives an empty compression view.
        const withoutJournal = analyzeTokens(state, messages)

        // AFTER: a real, renderable exact-compress record (anchor present) omitting "omitted".
        // Its commit references reading's own tool part, present in BOTH calls, so commitSurvives
        // is the only new fact — isolating the compression-view derivation as the sole variable.
        state.outputAuthority.records = [
            {
                kind: "exact-compress",
                authoredKey: {
                    messageOrdinal: 1,
                    messageCreatedAt: 1000,
                    messageId: "reading",
                    partIndex: 0,
                    partId: "prt_commit",
                    callId: "call_commit",
                },
                selectedSourceMessageIds: ["omitted"],
                removableMessageIds: [],
                omittedMessageIds: ["omitted"],
                retainedMessageIds: [],
                marginallyNewlyOmittedMessageIds: [],
                outputEffects: [],
                createdBlockId: 1,
                anchorMessageId: "reading",
                storedSummary: "summary body",
                consumedBlocks: [],
                preserveEvidence: [],
                commit: { kind: "tool-call", messageId: "reading", partId: "prt_commit", callId: "call_commit" },
                originProof: { kind: "bound-candidate", originBoundFingerprint: "fp" },
                forkLineage: [],
                recordIntegrityFingerprint: "fp",
            },
        ]

        const withJournal = analyzeTokens(state, messages)

        assert.notDeepEqual(
            withJournal,
            withoutJournal,
            "analyzeTokens' certified-mode compression-view derivation " +
                "(deriveCurrentCompressionSnapshot + isMessageOutsideModelView) must change the " +
                "reported breakdown once a real journal record omits a message. A command reading " +
                "a stale/no view (the wrong source §11.5 warns against — 'it never silently " +
                "consumes the classification view') would report the earlier, unfiltered numbers " +
                "unchanged. MUTATION THAT KILLS THIS TEST: analyzeTokens no longer deriving " +
                "compressionOmittedMessageIds from deriveCurrentCompressionSnapshot each call.",
        )
    })
})

// ============================================================================
// Family 6: suppression charge (native-only) — computeSuppressionCharge via applyManagement
// (CP-ctx-051 §4.3, §9.4 F-17×B-1; computeSuppressionCharge itself is private —
//  apply-management.ts:439 — reached only through the exported applyManagement)
// ============================================================================

describe("FAMILY suppression charge (native-only) — computeSuppressionCharge via applyManagement", () => {
    /**
     * A single EXACT-compress record with an ABSENT anchor -> unrenderable -> suppressed.
     * No durable floor owns the record-local omission. Constructing the exact record directly
     * isolates computeSuppressionCharge's OWN native-only check from queue/bind mechanics and
     * makes suppression's restoration observable.
     */
    function suppressionState(): any {
        const state: any = createSessionState()
        state.sessionId = "ses_supp"
        state.outputAuthority.records = [
            {
                kind: "exact-compress",
                authoredKey: {
                    messageOrdinal: 1,
                    messageCreatedAt: 1000,
                    messageId: "committer",
                    partIndex: 0,
                    partId: "prt_commit",
                    callId: "call_commit",
                },
                selectedSourceMessageIds: ["target"],
                removableMessageIds: [],
                omittedMessageIds: ["target"],
                retainedMessageIds: [],
                marginallyNewlyOmittedMessageIds: [],
                outputEffects: [],
                createdBlockId: 1,
                anchorMessageId: "GONE_ANCHOR", // absent from messages -> unrenderable -> suppressed
                storedSummary: "summary of target",
                consumedBlocks: [],
                preserveEvidence: [],
                commit: { kind: "tool-call", messageId: "committer", partId: "prt_commit", callId: "call_commit" },
                originProof: { kind: "bound-candidate", originBoundFingerprint: "fp" },
                forkLineage: [],
                recordIntegrityFingerprint: "fp",
            },
        ]
        return state
    }

    function suppressionMessages(targetCreatedAt: number): any[] {
        return [
            msg("committer", "assistant", 1000, [
                {
                    id: "prt_commit",
                    type: "tool",
                    callID: "call_commit",
                    tool: "compress",
                    state: { status: "completed", output: "ok" },
                },
            ]),
            msg("target", "assistant", targetCreatedAt, [
                textPart("prt_target", "target", "restored target body ".repeat(50)),
            ]),
        ]
    }

    it("does NOT charge a restored message that IS natively compacted", () => {
        const state = suppressionState()
        state.lastCompaction = 5000
        const messages = suppressionMessages(100) // target created BEFORE lastCompaction -> native
        assert.equal(isNativelyCompacted(state, messages[1]), true, "precondition: target is native")

        applyManagement(state, noopLogger(), config(), messages)

        assert.deepEqual(state.pendingUnrenderableBlockIds, [1], "precondition: the record was suppressed")
        assert.equal(
            state.overflowBoundEffects.suppressionCharge,
            0,
            "a restored message that IS natively compacted must not be charged, even though the " +
                "journal-replay omission alone would otherwise restore it. MUTATION THAT KILLS " +
                "THIS TEST: removing the `if (isNativelyCompacted(state, msg)) continue` guard " +
                "in computeSuppressionCharge's source-restoration loop (apply-management.ts:476).",
        )
    })

    it("DOES charge a restored message that is journal-omitted but NOT natively compacted", () => {
        const state = suppressionState()
        state.lastCompaction = 500
        const messages = suppressionMessages(9000) // target created AFTER lastCompaction -> not native
        assert.equal(isNativelyCompacted(state, messages[1]), false, "precondition: target is not native")

        applyManagement(state, noopLogger(), config(), messages)

        assert.deepEqual(state.pendingUnrenderableBlockIds, [1], "precondition: the record was suppressed")
        assert.ok(
            state.overflowBoundEffects.suppressionCharge > 0,
            "a restored message that is ONLY journal-omitted (not natively compacted) must be " +
                "charged for the content suppression put back into the view; treating the " +
                "record-local omission as native would wrongly skip it. MUTATION THAT KILLS " +
                "THIS TEST: substituting the counterfactual compression-omission membership " +
                "for the direct isNativelyCompacted check.",
        )
    })
})

// ============================================================================
// Family 7: journal-reconciliation guards (native-only) — computeJournalReconciliation
// ============================================================================

describe("FAMILY journal-reconciliation guards (native-only) — computeJournalReconciliation", () => {
    /**
     * A record whose commit references a message/part ABSENT from `messages` -> commitSurvives
     * is false -> the record is SKIPPED on replay ("the skip IS the undo", CJ-1) -> its omitted
     * "target" is a restoration candidate. No durable floor owns it, for the same isolation
     * reason as family 6's fixture.
     */
    function reconciliationState(targetCreatedAt: number): any {
        const state: any = createSessionState()
        state.outputAuthority.records = [
            {
                kind: "exact-compress",
                authoredKey: {
                    messageOrdinal: 1,
                    messageCreatedAt: targetCreatedAt,
                    messageId: "REMOVED",
                    partIndex: 0,
                    partId: "prt_removed",
                    callId: "call_removed",
                },
                selectedSourceMessageIds: ["target"],
                removableMessageIds: [],
                omittedMessageIds: ["target"],
                retainedMessageIds: [],
                marginallyNewlyOmittedMessageIds: [],
                outputEffects: [],
                createdBlockId: 1,
                anchorMessageId: "reading",
                storedSummary: "summary",
                consumedBlocks: [],
                preserveEvidence: [],
                // References a message/part ABSENT from `messages` below.
                commit: { kind: "tool-call", messageId: "REMOVED", partId: "prt_removed", callId: "call_removed" },
                originProof: { kind: "bound-candidate", originBoundFingerprint: "fp" },
                forkLineage: [],
                recordIntegrityFingerprint: "fp",
            },
        ]
        return state
    }

    function reconciliationMessages(targetCreatedAt: number): any[] {
        return [
            msg("target", "assistant", targetCreatedAt, [
                textPart("prt_t", "target", "undone content ".repeat(50)),
            ]),
            msg(
                "reading",
                "assistant",
                6000,
                [{ id: "prt_sf", type: "step-finish" }],
                { tokens: { input: 1000, output: 50, reasoning: 0, cache: { read: 0, write: 0 } } },
            ),
        ]
    }

    it("compressionUndoGrowth does NOT charge an undo-restored message that IS natively compacted", () => {
        const state = reconciliationState(100)
        state.lastCompaction = 5000
        const messages = reconciliationMessages(100) // target BEFORE lastCompaction -> native
        assert.equal(isNativelyCompacted(state, messages[0]), true, "precondition: target is native")
        const counter = resolveOverflowTokenCounter({})

        const result = computeJournalReconciliation({
            state,
            messages,
            counter,
            cutoff: { messageId: "reading", partId: "prt_sf" },
        })

        assert.equal(
            result.compressionUndoGrowth,
            0,
            "the record's skip genuinely undoes its omission of `target`, but `target` IS " +
                "natively compacted, so the restoration must not be charged as growth. MUTATION " +
                "THAT KILLS THIS TEST: removing the `if (isNativelyCompacted(state, msg)) " +
                "continue` guard in the compression-undo restoration loop " +
                "(journal-reconciliation.ts:309).",
        )
    })

    it("compressionUndoGrowth DOES charge an undo-restored message that is journal-omitted but NOT natively compacted", () => {
        const state = reconciliationState(9000)
        state.lastCompaction = 500
        const messages = reconciliationMessages(9000) // target AFTER lastCompaction -> not native
        assert.equal(isNativelyCompacted(state, messages[0]), false, "precondition: target is not native")
        const counter = resolveOverflowTokenCounter({})

        const result = computeJournalReconciliation({
            state,
            messages,
            counter,
            cutoff: { messageId: "reading", partId: "prt_sf" },
        })

        assert.ok(
            result.compressionUndoGrowth > 0,
            "a restored message that is ONLY journal-omitted (not natively compacted) must be " +
                "charged. MUTATION THAT KILLS THIS TEST: substituting an isMessageOutsideModelView " +
                "-shaped check (or any check that also fires on the journal-omission alone) for " +
                "the direct isNativelyCompacted(state, msg) check at the same site — that would " +
                "wrongly zero this charge too, which is the exact regression this test pins " +
                "against the sibling test above.",
        )
    })
})

// ============================================================================
// Family 8: target-classification (native-only) — buildAsyncRegionContext, buildManagementActiveView
// ============================================================================

describe("FAMILY target-classification (native-only) — buildAsyncRegionContext, buildManagementActiveView", () => {
    it("buildAsyncRegionContext's nativeCompactedMessageIds contains only the natively-compacted message, never a merely-later one", () => {
        const state: any = createSessionState()
        state.lastCompaction = 500

        const nativeOnly = msg("nativeOnly", "user", 100)
        const journalOnly = msg("journalOnly", "user", 900)
        const messages = [nativeOnly, journalOnly]

        const context = buildAsyncRegionContext(state, messages)

        assert.equal(context.nativeCompactedMessageIds.has("nativeOnly"), true)
        assert.equal(
            context.nativeCompactedMessageIds.has("journalOnly"),
            false,
            "buildAsyncRegionContext's own native-compaction view must never mark a merely-later " +
                "message as natively compacted; compression omission is this codebase's SEPARATE " +
                "axis (COA-2), sourced elsewhere (its own compressionView field). MUTATION THAT " +
                "KILLS THIS TEST: buildAsyncRegionContext populating nativeCompactedMessageIds " +
                "from anything other than isNativelyCompacted per-message (target-classification.ts:320).",
        )
    })

    it("buildManagementActiveView's classification for a tool changes when ONLY native compaction (state.lastCompaction) changes, proving it is consulted independently", () => {
        const messages = [msg("parent", "assistant", 1000, [toolPart("call_x")])]

        const compactedState: any = createSessionState()
        compactedState.lastCompaction = 5000 // parent (created 1000) IS natively compacted

        const notCompactedState: any = createSessionState()
        notCompactedState.lastCompaction = 0 // parent is NOT natively compacted

        const compactedView: any = buildManagementActiveView(compactedState, messages, ["call_x"]).get("call_x")
        const notCompactedView: any = buildManagementActiveView(notCompactedState, messages, ["call_x"]).get("call_x")

        assert.notDeepEqual(
            compactedView,
            notCompactedView,
            "with the same messages and the same callID, toggling ONLY state.lastCompaction must " +
                "change the classification — proving isNativelyCompacted is consulted independently " +
                "rather than folded away. MUTATION THAT KILLS THIS TEST: buildManagementActiveView " +
                "no longer building compactedCallIds from isNativelyCompacted per-parent " +
                "(target-classification.ts:98), e.g. hardcoding it empty or deriving it from " +
                "compressionView instead.",
        )
    })
})

// ============================================================================
// Boundary-order control — an overflow-preflight compression mutation invalidates the
// pre-accounting (boundary-1) snapshot; boundary 4/final overflow must see the post-queue set
// (CP-ctx-051 §4.4 points 3-5)
// ============================================================================

describe("BOUNDARY-ORDER CONTROL — boundary 1 vs boundary 4 across an overflow-preflight queue mutation", () => {
    const AUTHORED_KEY = {
        messageOrdinal: 1,
        messageCreatedAt: 200,
        messageId: "a1",
        partIndex: 1,
        partId: "prt_cmp",
        callId: "call_cmp",
    }

    /** Newest message's parts all carry ids, matching the shape a real compress commit binds to. */
    function boundaryMessages(): any[] {
        return [
            {
                info: {
                    id: "u1",
                    sessionID: "ses_boundary",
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

    function boundaryConfig(): any {
        const cfg = deepCloneConfig(defaultConfig)
        cfg.compactionAuto = false
        cfg.contextAwareness.enabled = true
        // Mutate the EXISTING default-populated object rather than replacing it — a full
        // replace drops excludedTools/reachBackstopPct/etc. that classifyRecoveryTier reads
        // once overflow genuinely triggers and candidate collection runs.
        cfg.contextAwareness.overflowProtection.enabled = true
        cfg.contextAwareness.hardFloor = { enabled: true, retentionPct: 0.5 }
        cfg.contextAwareness.stepProtection = 0
        cfg.tools.settings.protectedTools = ["task"]
        cfg.tools.compress.permission = "ask"
        cfg.tools.compress.protectedTools = ["task"]
        return cfg
    }

    it("a boundary-1 snapshot taken BEFORE the preflight's queue application does not see the record the preflight installs; a fresh snapshot taken AFTER it does — and final overflow's own result differs between the two sets", () => {
        const state: any = createSessionState()
        state.sessionId = "ses_boundary"
        state.modelContextLimit = 200_000
        // Genuinely near the trigger threshold (~196,000 with the default ~4,000 safety
        // margin), not just a modest fraction of the limit — applyQueueOnOverflowPreflight
        // gates auto-application on projectOverflow() actually exceeding it (hooks.ts:315),
        // so a comfortably-under-limit count would correctly decline before the fixture's
        // staged compress ever gets a chance to install.
        state.contextAwareness.lastTokenCount = 195_000
        stageOperation(state, {
            tool: "compress",
            plannedDelta: 400,
            origins: new Map(),
            authoredKey: AUTHORED_KEY,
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

        const messages = boundaryMessages()
        const reading = messages[1]
        Object.assign(reading.info, { providerID: state.ordinaryReadingIdentity.providerId,
            modelID: state.ordinaryReadingIdentity.modelId })
        reading.info.tokens.input = 194_900
        establishTestAcceptedReading(state, reading)
        const cfg = boundaryConfig()

        // BOUNDARY 1: derived BEFORE the preflight's queue application (§4.4 point 1).
        const boundary1 = deriveCurrentCompressionSnapshot(state, messages)
        assert.equal(boundary1.view.omittedMessageIds.has("u1"), false, "precondition: u1 not yet compressed")

        // Queue mutation (§4.4 point 3): the preflight installs a REAL compress-journal record.
        const applied = applyQueueOnOverflowPreflight(state, cfg, noopLogger(), messages, new Set<string>())
        assert.notEqual(applied, null, "precondition: the queue applied")
        assert.equal(state.outputAuthority.records.length, 1, "precondition: an exact record was committed")

        // BOUNDARY 4: a FRESH snapshot derived AFTER the mutation (§4.4 point 4).
        const boundary4 = deriveCurrentCompressionSnapshot(state, messages)

        assert.equal(
            boundary4.view.omittedMessageIds.has("u1"),
            true,
            "a fresh post-queue derivation must see the newly-installed omission; §4.4 point 4 " +
                "requires boundary 4 to derive from POST-QUEUE authority.",
        )
        assert.equal(
            boundary1.view.omittedMessageIds.has("u1"),
            false,
            "the EARLIER boundary-1 snapshot is unaffected by the later mutation — reusing IT at " +
                "boundary 4 (the no-op reuse §4.4 point 5 permits only absent an intervening " +
                "mutation) would silently omit nothing here.",
        )

        // Close the loop on the named requirement: final overflow's own result must differ
        // between the stale boundary-1 set and the fresh boundary-4 set.
        const withStaleBoundary1Set = applyOverflowProtection(
            state,
            noopLogger(),
            cfg,
            messages,
            boundary1.view.omittedMessageIds,
        )
        const withFreshBoundary4Set = applyOverflowProtection(
            state,
            noopLogger(),
            cfg,
            messages,
            boundary4.view.omittedMessageIds,
        )
        assert.notDeepEqual(
            withStaleBoundary1Set,
            withFreshBoundary4Set,
            "final overflow's own result must differ between the stale boundary-1 set and the " +
                "fresh boundary-4 set; production wires it to the latter " +
                "(hooks.ts: final applyOverflowProtection receives `renderSnapshot.view." +
                "omittedMessageIds`, from applyManagement's own fresh boundary-4 derivation, " +
                "never the earlier preAccountingOmissions the preflight used) precisely so this " +
                "divergence can never reach it. MUTATION THAT KILLS THIS TEST: hooks.ts passing " +
                "the boundary-1 set (or any snapshot computed before the queue mutation) to the " +
                "final applyOverflowProtection call instead of applyManagement's fresh return value.",
        )
    })

    it("the transform wires final overflow to the fresh boundary-4 snapshot, not boundary 1", () => {
        const hooks = readFileSync(new URL("../lib/hooks.ts", import.meta.url), "utf8")
        const finalOverflowCall = hooks.slice(
            hooks.lastIndexOf("const overflowResult = applyOverflowProtection("),
            hooks.indexOf("if (overflowResult.warning)", hooks.lastIndexOf("const overflowResult")),
        )

        assert.match(finalOverflowCall, /renderSnapshot\.view\.omittedMessageIds/)
        assert.doesNotMatch(
            finalOverflowCall,
            /preAccountingOmissions/,
            "MUTATION THAT KILLS THIS TEST: reusing boundary 1 after overflow preflight may have " +
                "installed new compression authority",
        )
    })
})

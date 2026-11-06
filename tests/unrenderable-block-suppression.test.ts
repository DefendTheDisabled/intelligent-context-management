import { describe, it, before } from "node:test"
import assert from "node:assert/strict"
import { seedCurrentLegacyBlocks } from "./output-authority-fixtures.js"
import type { WithParts } from "../lib/state/types.js"

// ================================================================
// F-17 — per-block render suppression on the authoritative transform path.
//
// THE DEFECT THIS PINS. `commitSurvives` returns true unconditionally for
// `legacy-unanchored` (D-D: no per-block commit proof to test), so a legacy
// record is never skipped by replay and always enters the active set.
// `assertRenderable` then throws when its anchor is absent from post-cleanup
// raw. That throw originates inside `applyManagement`, which the transform
// handler calls with no catch open anywhere above it — so ONE unrenderable
// block failed EVERY subsequent provider request, indefinitely, with no
// in-session exit. Recovery was out-of-band only (edit the sidecar, or disable
// ICM).
//
// An exact record is immune by construction: cleanup that removes its anchor
// removes its commit part too, so `commitSurvives` goes false and skip-is-the-
// undo self-heals. A legacy record has no boundary to fail — which is why the
// fixtures below are legacy-graded, via the v3 bridge.
//
// WHAT IS NOT DONE HERE, deliberately: prevention. Giving legacy records
// anchor-tolerance in replay would contradict D-D/CJ-8's "a legacy record ...
// must never be skipped by replay", which is settled design. The catch is also
// strictly wider — it reaches the two causes prevention could not: an
// empty/invalid stored summary, and an anchor collision (EX-2(ii)).
// ================================================================

let createSessionState: any
let applyManagement: any
let deriveCompressionView: any
let deriveCompressionSnapshot: any
let assertRenderable: any
let composeCompressionJournal: any
let legacyOmitFloor: any
let buildUnrenderableBlocksWarning: any
let UnrenderableCompressionError: any
let buildRawMessageIndex: any
let defaultConfig: any
let deepCloneConfig: any
let sealLegacyRecord: any
let validateCompressionGraph: any
let computeStoredSummaryFingerprint: any
let resolveOverflowTokenCounter: any
let projectOverflow: any

function fakeLogger(): any {
    const l: any = { debug() {}, info() {}, warn() {}, error() {}, async saveContext() {} }
    l.forSession = () => l
    return l
}

before(async () => {
    ;({ createSessionState } = await import("../lib/state/state.js"))
    ;({ applyManagement } = await import("../lib/messages/apply-management.js"))
    ;({
        deriveCompressionView,
        deriveCompressionSnapshot,
        assertRenderable,
        composeCompressionJournal,
        legacyOmitFloor,
        buildUnrenderableBlocksWarning,
        UnrenderableCompressionError,
    } = await import("../lib/state/compress-journal.js"))
    ;({ buildRawMessageIndex } = await import("../lib/messages/active-representation.js"))
    ;({ defaultConfig, deepCloneConfig } = await import("../lib/config.js"))
    ;({ sealLegacyRecord, validateCompressionGraph } = await import("../lib/state/compress-journal.js"))
    ;({ computeStoredSummaryFingerprint } = await import("../lib/state/fingerprints.js"))
    ;({ resolveOverflowTokenCounter } = await import("../lib/token-utils.js"))
    ;({ projectOverflow } = await import("../lib/messages/overflow-protection.js"))
})

/**
 * A REAL user message — one carrying an ordinary text part, and the `agent`/`model` fields a
 * stored `SessionV1.User` carries.
 *
 * Neither is decoration, and each is load-bearing for a different reason.
 *
 * The PART: `getLastUserMessage` skips a message holding no non-ignored part, and
 * `filterCompressedRanges` needs a user message as the base for the synthetic it injects — with
 * none it logs "No user message found for compress summary" and injects NOTHING. Every fixture
 * in this file was partless, so no summary had ever rendered here, which the pre-existing
 * assertions (doesNotThrow, an empty warning list) could not detect, and which is exactly why
 * the positive-capability assertions were added.
 *
 * The PROMPT FIELDS: CP-040 DR-1 routed `getLastUserMessage` from a negated
 * `isIgnoredUserMessage` test to `isIcmTurnBoundaryMessage`, which additionally requires the
 * fields OpenCode stores on a prompt-driving record. All TEN sites that persist a
 * `SessionV1.User` carry them (verified at `d8c23abcb`; corrected from five at CP-040 DD-7
 * Revision 14 — two mint no literal `role`), so a fixture without them is a message
 * production never emits — and it would silently restore the very no-base condition the part
 * above was added to fix.
 */
function message(id: string): WithParts {
    return {
        info: {
            id,
            sessionID: "ses_f17",
            role: "user",
            time: { created: 1000 },
            agent: "build",
            model: { providerID: "anthropic", modelID: "claude-opus-5" },
        },
        parts: [{ id: `prt_${id}`, sessionID: "ses_f17", messageID: id, type: "text", text: `body of ${id}` }],
    } as any
}

/**
 * A session holding v3-shaped summaries, which `composeCompressionJournal` bridges into
 * always-surviving `legacy-unanchored` records — the exact grade F-17 concerns.
 */
function stateWithSummaries(summaries: Array<{ blockId: number; anchorMessageId: string; summary: string }>): any {
    const state = createSessionState()
    state.sessionId = "ses_f17"
    seedCurrentLegacyBlocks(state, summaries)
    return state
}

const config = () => deepCloneConfig(defaultConfig)

/**
 * The model-facing bytes `applyManagement` left behind. Summaries are injected as synthetic
 * user messages, so serializing the transformed array is what actually answers "did this
 * render?" — the question `doesNotThrow` and an empty warning list cannot reach.
 */
const rendered = (messages: WithParts[]): string => JSON.stringify(messages)

const deriveSnapshot = (
    state: any,
    messages: WithParts[],
    mode: "certifying" | "non-certifying",
    alreadyWarnedBlockIds: ReadonlySet<number> = new Set(),
): any => {
    const raw = buildRawMessageIndex(messages)
    return deriveCompressionSnapshot({
        journal: composeCompressionJournal(state),
        legacyCompressedMessageIds: legacyOmitFloor(state),
        raw,
        commitSurvives: () => true,
        mode,
        alreadyWarnedBlockIds,
    })
}

describe("CP-ctx-051 §4.3 — pure compression snapshot kernel", () => {
    it("certifying mode suppresses, replays to a renderable view, and returns reporting events", () => {
        const state = stateWithSummaries([
            { blockId: 1, anchorMessageId: "gone", summary: "s1" },
            { blockId: 2, anchorMessageId: "present", summary: "s2" },
        ])
        const warned = new Set<number>([1])
        const journalBefore = JSON.stringify(composeCompressionJournal(state))

        const snapshot = deriveSnapshot(state, [message("present")], "certifying", warned)

        assert.strictEqual(snapshot.raw.messagesById.get("present")?.info.id, "present")
        assert.deepEqual([...snapshot.suppressedBlockIds], [1])
        assert.deepEqual(snapshot.suppressionEvents, [
            {
                blockId: 1,
                reason: "anchor message gone is absent from post-cleanup raw (block b1)",
                firstSighting: false,
            },
        ])
        assert.deepEqual([...snapshot.view.activeBlocks.keys()], [2])
        assert.doesNotThrow(() => assertRenderable(snapshot.view.activeBlocks, snapshot.raw))
        assert.deepEqual([...warned], [1], "read-only first-sighting input is not mutated")
        assert.equal(
            JSON.stringify(composeCompressionJournal(state)),
            journalBefore,
            "kernel does not mutate journal state",
        )
        assert.deepEqual(state.pendingUnrenderableBlockIds, [], "kernel does not queue warnings")
    })

    it("non-certifying mode performs one unsuppressed replay with renderability disabled", () => {
        const state = stateWithSummaries([
            { blockId: 1, anchorMessageId: "gone", summary: "s1" },
        ])

        const snapshot = deriveSnapshot(state, [message("present")], "non-certifying")

        assert.deepEqual([...snapshot.suppressedBlockIds], [])
        assert.deepEqual(snapshot.suppressionEvents, [])
        assert.deepEqual([...snapshot.view.activeBlocks.keys()], [1])
        assert.throws(
            () => assertRenderable(snapshot.view.activeBlocks, snapshot.raw),
            UnrenderableCompressionError,
            "the non-certifying result cannot authorize provider rendering",
        )
    })

    it("propagates a non-UnrenderableCompressionError unchanged", () => {
        const state = createSessionState()
        const raw = buildRawMessageIndex([message("present")])
        const sentinel = new Error("commit-survival failed")
        const exact: any = {
            kind: "exact-compress",
            createdBlockId: 1,
            anchorMessageId: "present",
            storedSummary: "s1",
            omittedMessageIds: [],
            consumedBlocks: [],
            commit: { kind: "legacy-message", messageId: "present" },
        }

        assert.throws(
            () =>
                deriveCompressionSnapshot({
                    journal: [exact],
                    legacyCompressedMessageIds: [],
                    raw,
                    commitSurvives: () => {
                        throw sentinel
                    },
                    mode: "certifying",
                    alreadyWarnedBlockIds: new Set(),
                }),
            (error: unknown) => error === sentinel,
        )
        assert.deepEqual(state.pendingUnrenderableBlockIds, [])
    })

    it("records the unsuccessful attempt to construct a well-formed no-progress witness", () => {
        // Tried both shapes that could approach the guard without inventing a foreign throw:
        // (1) suppress every record through distinct absent anchors, and (2) suppress one side
        // of an active-anchor collision. In (1), each throw names a new record-backed block and
        // the replay after the final suppression has an empty active map, so it returns before
        // `suppressed.size >= journal.length` can be observed by another catch. In (2), filtering
        // the named loser removes the collision and replay certifies. Repeating a block ID would
        // require a duplicate-ID journal (not well formed) or an error from a record already
        // filtered out. The guard therefore remains a fail-closed anti-loop invariant, not a
        // reachable result state; this test is the §11.2 item-10 recorded negative outcome.
        const allAbsent = stateWithSummaries([
            { blockId: 1, anchorMessageId: "gone-1", summary: "s1" },
            { blockId: 2, anchorMessageId: "gone-2", summary: "s2" },
        ])
        const absentSnapshot = deriveSnapshot(allAbsent, [message("present")], "certifying")
        assert.deepEqual([...absentSnapshot.suppressedBlockIds], [1, 2])
        assert.equal(absentSnapshot.view.activeBlocks.size, 0)
        assert.doesNotThrow(() =>
            assertRenderable(absentSnapshot.view.activeBlocks, absentSnapshot.raw),
        )

        const collision = stateWithSummaries([
            { blockId: 1, anchorMessageId: "present", summary: "s1" },
            { blockId: 2, anchorMessageId: "present", summary: "s2" },
        ])
        const collisionSnapshot = deriveSnapshot(
            collision,
            [message("present")],
            "certifying",
        )
        assert.deepEqual([...collisionSnapshot.suppressedBlockIds], [2])
        assert.deepEqual([...collisionSnapshot.view.activeBlocks.keys()], [1])
        assert.doesNotThrow(() =>
            assertRenderable(collisionSnapshot.view.activeBlocks, collisionSnapshot.raw),
        )
    })
})

describe("F-17 unrenderable blocks suppress per-block, never per-session", () => {
    it("CONTROL: the underlying CJ-7 throw still exists — this is what is being caught", () => {
        // Without this, every "doesNotThrow" below could pass because the fixture never
        // produced the condition at all. Derived directly — bypassing applyManagement's
        // suppression loop — the very same journal and raw MUST still fail closed.
        const state = stateWithSummaries([{ blockId: 1, anchorMessageId: "gone", summary: "s1" }])
        const derive = (raw: any) =>
            deriveCompressionView({
                journal: composeCompressionJournal(state),
                legacyCompressedMessageIds: legacyOmitFloor(state),
                raw,
                commitSurvives: () => true,
                enforceRenderability: true,
            })

        assert.throws(() => derive(buildRawMessageIndex([message("present")])), UnrenderableCompressionError)
        // Paired negative: with the anchor present the same call is clean, so the throw
        // discriminates anchor presence rather than firing on any input.
        assert.doesNotThrow(() => derive(buildRawMessageIndex([message("present"), message("gone")])))
    })

    it("an absent anchor no longer fails the whole request closed", () => {
        const state = stateWithSummaries([{ blockId: 1, anchorMessageId: "gone", summary: "s1" }])
        const messages = [message("present")]

        assert.doesNotThrow(() => applyManagement(state, fakeLogger(), config(), messages))
        assert.deepEqual(state.pendingUnrenderableBlockIds, [1], "the block is suppressed and reported")
    })

    it("NEGATIVE CONTROL: a renderable block suppresses nothing", () => {
        const state = stateWithSummaries([{ blockId: 1, anchorMessageId: "present", summary: "s1" }])
        const messages = [message("present")]

        assert.doesNotThrow(() => applyManagement(state, fakeLogger(), config(), messages))
        assert.deepEqual(state.pendingUnrenderableBlockIds, [], "no suppression when the anchor is there")
    })

    it("suppression is per-block — a sibling with a live anchor is untouched", () => {
        const state = stateWithSummaries([
            { blockId: 1, anchorMessageId: "gone", summary: "s1" },
            { blockId: 2, anchorMessageId: "present", summary: "s2" },
        ])
        const messages = [message("present")]

        applyManagement(state, fakeLogger(), config(), messages)
        assert.deepEqual(state.pendingUnrenderableBlockIds, [1], "only the unrenderable one is dropped")
        // "Per-block" is a claim about the SURVIVOR, so the survivor's bytes are the evidence.
        const view = rendered(messages)
        assert.equal(view.includes("s2"), true, "the live-anchored sibling still renders")
        assert.equal(view.includes("s1"), false, "and the suppressed one does not")
    })

    it("reports once per block, not once per step", () => {
        const state = stateWithSummaries([{ blockId: 1, anchorMessageId: "gone", summary: "s1" }])
        const messages = [message("present")]

        applyManagement(state, fakeLogger(), config(), messages)
        state.pendingUnrenderableBlockIds = [] // the drain hooks.ts performs each step
        applyManagement(state, fakeLogger(), config(), messages)

        assert.deepEqual(state.pendingUnrenderableBlockIds, [], "the same block does not re-announce")
    })

    it("keeps first-sighting ERROR and repeat-sighting DEBUG at the applyManagement boundary", () => {
        const state = stateWithSummaries([
            { blockId: 1, anchorMessageId: "gone", summary: "s1" },
        ])
        const events: Array<{ level: string; message: string; data: any }> = []
        const logger: any = {
            info() {},
            warn() {},
            async saveContext() {},
            error(message: string, data: any) {
                events.push({ level: "error", message, data })
            },
            debug(message: string, data: any) {
                events.push({ level: "debug", message, data })
            },
        }
        logger.forSession = () => logger

        applyManagement(state, logger, config(), [message("present")])
        state.pendingUnrenderableBlockIds = []
        applyManagement(state, logger, config(), [message("present")])

        const suppressionEvents = events.filter((event) =>
            event.message.startsWith("Compression block suppressed"),
        )
        assert.deepEqual(
            suppressionEvents.map(({ level, data }) => ({
                level,
                blockId: data.blockId,
                firstSighting: data.firstSighting,
            })),
            [
                { level: "error", blockId: 1, firstSighting: true },
                { level: "debug", blockId: 1, firstSighting: false },
            ],
        )
        assert.deepEqual(state.pendingUnrenderableBlockIds, [], "repeat sighting is not re-queued")
    })

    it("suppression is per-step: a returning anchor renders again with no lingering state", () => {
        const state = stateWithSummaries([{ blockId: 1, anchorMessageId: "comesback", summary: "s1" }])

        const suppressedStep = [message("present")]
        applyManagement(state, fakeLogger(), config(), suppressedStep)
        assert.deepEqual(state.pendingUnrenderableBlockIds, [1])
        // The NEGATIVE half of the pair. Asserting only `doesNotThrow` below would pass on an
        // implementation that suppressed the block permanently, so the absence has to be
        // pinned here for the presence below to mean anything.
        assert.equal(rendered(suppressedStep).includes("s1"), false, "suppressed: the summary is not in the view")

        // Nothing was persisted or latched, so the block is simply renderable again — which is
        // the continuable-terminal property the fix exists to provide. The POSITIVE capability
        // is rendered bytes, not a silent step: `doesNotThrow` plus an empty warning list is
        // satisfied by a view that renders nothing at all.
        state.pendingUnrenderableBlockIds = []
        const returnedStep = [message("present"), message("comesback")]
        assert.doesNotThrow(() => applyManagement(state, fakeLogger(), config(), returnedStep))
        assert.deepEqual(state.pendingUnrenderableBlockIds, [])
        assert.equal(rendered(returnedStep).includes("s1"), true, "returned: the summary bytes are in the view")
    })

    it("converges on an anchor COLLISION too, suppressing the loser and rendering the winner", () => {
        // EX-2(ii)'s cause, and the second reason the catch was chosen over prevention:
        // anchor-tolerance for legacy records could never have reached this one. Two active
        // blocks on a single anchor throw `shared with active block`, which the loop resolves
        // by suppressing one and re-deriving — so it must converge rather than alternate.
        const state = stateWithSummaries([
            { blockId: 1, anchorMessageId: "present", summary: "s1" },
            { blockId: 2, anchorMessageId: "present", summary: "s2" },
        ])

        const messages = [message("present")]
        assert.doesNotThrow(() => applyManagement(state, fakeLogger(), config(), messages))
        assert.deepEqual(state.pendingUnrenderableBlockIds, [2], "one is suppressed; the other renders")
        const view = rendered(messages)
        assert.equal(view.includes("s1"), true, "the winner's summary bytes reach the view")
        assert.equal(view.includes("s2"), false, "the loser's do not — convergence, not alternation")
    })

    // NOTE — why there is no "malformed graph still fails closed" test here.
    //
    // A first draft asserted that two records sharing a `createdBlockId` reach
    // `CompressionGraphError` through `applyManagement`. It does not, and the premise was
    // wrong rather than the code: `validateCompressionGraph` is a BIND-time and LOAD-time gate
    // (`bind.ts`, `migration.ts`) and is never called on the render path, while
    // `composeCompressionJournal` performs no validation and `replayCompressionJournal`'s
    // `activeBlocks.set(createdBlockId, …)` simply overwrites a duplicate. So no graph defect
    // is observable from here to begin with.
    //
    // The catch's narrowness is therefore carried by two structural facts rather than by a
    // test that cannot exist: it rethrows anything failing `instanceof
    // UnrenderableCompressionError`, and `composeCompressionJournal` is invoked OUTSIDE the
    // try, so a journal that cannot even be composed fails closed as §2.9 requires.

    // ============================================================
    // F-17 x B-1 — suppression is an ACCOUNTING event (§9.4)
    //
    // THE DEFECT THIS PINS. B-1's survival pass keys purely on commit survival, and a
    // `legacy-unanchored` record ALWAYS survives (D-D: no commit proof to test) — so it
    // reports zero for a record that survives replay and is then filtered at RENDER.
    // Filtering reuses "the skip IS the undo", so a predecessor the record consumed
    // reactivates and its summary renders. That summary is injected at its own anchor,
    // typically BEFORE the bound reading, so `estimatePostReadingGrowthForOverflow` misses
    // it too. Neither pass sees it, and the rendered request is larger than the projection.
    // ============================================================
    describe("charges what suppression added to the view", () => {
        /** ~24K o200k tokens — the sealed case's magnitude, against a 16,000-token default
         *  safetyMargin + operationalRoom. No code-enforced summary bound makes that
         *  allowance an invariant, which is why the delta is not safely absorbed. */
        const BIG = "Restored conversation content a compression block stood in for. 1234567890 ".repeat(1600)
        const SMALL = "tiny"
        const o200k = () => resolveOverflowTokenCounter({ providerId: "openai", modelId: "gpt-5.6" })

        /** A user message carrying a real model, so the counter resolves o200k rather than
         *  falling through to the byte-length upper bound.
         *
         *  `agent` added by CP-040 DR-1, and it is what makes the model above REACH the counter:
         *  the counter is resolved from `getLastUserMessage(...)?.info.model`, and that selector
         *  now asks `isIcmTurnBoundaryMessage`, which requires agent AND model together. Without
         *  `agent` this fixture selects nothing, `modelId` resolves empty, and the counter falls
         *  back to the unfactored `claude2` branch — silently defeating the o200k intent this
         *  comment states. */
        const modelMessage = (id: string): WithParts =>
            ({
                info: {
                    id,
                    sessionID: "ses_f17",
                    role: "user",
                    time: { created: 1000 },
                    agent: "build",
                    model: { providerID: "openai", modelID: "gpt-5.6" },
                },
                parts: [{ id: `prt_${id}`, sessionID: "ses_f17", messageID: id, type: "text", text: "hello" }],
            }) as any

        const legacy = (blockId: number, anchor: string, summary: string, consumes?: any) =>
            sealLegacyRecord(
                {
                    kind: "legacy-compress",
                    createdBlockId: blockId,
                    anchorMessageId: anchor,
                    storedSummary: summary,
                    commit: { kind: "legacy-unanchored" },
                    originProof: { kind: "legacy-migration", originMigrationFingerprint: "" },
                    forkLineage: [],
                    recordIntegrityFingerprint: "",
                    ...(consumes ? { consumedBlocks: [consumes] } : {}),
                },
                [],
            )

        /** Successor (b2, anchor GONE) consumes predecessor (b1, anchor PRESENT, LARGE). */
        function sealedPair(): any {
            const state = createSessionState() as any
            state.sessionId = "ses_f17"
            const predecessor = legacy(1, "present", BIG)
            const successor = legacy(2, "gone", SMALL, {
                blockId: 1,
                producerKind: "legacy-compress",
                anchorMessageId: "present",
                storedSummaryFingerprint: computeStoredSummaryFingerprint(BIG),
            })
            state.outputAuthority.records = [predecessor, successor]
            state.outputAuthority.nextCompressBlockId = 3
            return state
        }

        it("PRODUCTION-VALID: the fixture passes the real graph validator", () => {
            // Without this the case could be dismissed as contrived. It is not: this is a
            // well-formed journal that the production gate accepts.
            assert.doesNotThrow(() => validateCompressionGraph(composeCompressionJournal(sealedPair())))
        })

        it("charges the reactivated predecessor the survival pass reported as zero", () => {
            const state = sealedPair()
            const messages = [modelMessage("present")]

            applyManagement(state, fakeLogger(), config(), messages)

            // The rendered outcome first, so the charge is anchored to something real: b2 is
            // suppressed and b1's large summary is what the provider will actually receive.
            assert.deepEqual(state.pendingUnrenderableBlockIds, [2])
            assert.equal(rendered(messages).includes(SMALL), false, "the unrenderable successor is gone")
            assert.ok(rendered(messages).includes(BIG.slice(0, 60)), "and the predecessor renders instead")

            const expected = o200k().count(BIG)
            assert.equal(
                state.overflowBoundEffects.suppressionCharge,
                expected,
                "the charge covers exactly the summary suppression put back into the view",
            )
            // The magnitude claim, asserted rather than assumed: this is not absorbable by
            // the configured allowance, which is what made it a blocker rather than a note.
            assert.ok(expected > 16_000, `sealed-case magnitude (${expected}) exceeds the 16,000 default margin`)
        })

        it("NEGATIVE CONTROL: a step that suppresses nothing charges nothing", () => {
            // Without this, an implementation that charged on every step would pass above.
            const state = sealedPair()
            const messages = [modelMessage("present"), modelMessage("gone")]

            applyManagement(state, fakeLogger(), config(), messages)

            assert.deepEqual(state.pendingUnrenderableBlockIds, [], "nothing is unrenderable")
            assert.equal(state.overflowBoundEffects.suppressionCharge, 0)
        })

        it("does NOT charge from a speculative valuation pass", () => {
            // A speculative pass values a message SUBSET and relaxes renderability, so
            // anything it 'suppresses' is an artefact of the subset rather than a fact about
            // the next request. Seeded non-zero so the assertion proves the write is SKIPPED
            // rather than merely happening to be zero.
            const state = sealedPair()
            state.overflowBoundEffects.suppressionCharge = 4242

            applyManagement(state, fakeLogger(), config(), [modelMessage("present")], {
                speculative: true,
                speculativeOmissionOverlay: new Set<string>(),
                // The transcript the subset was taken from — survival is a fact about it, not
                // about the clone being valued (Gate C B1).
                speculativeSurvivalSource: [modelMessage("present"), modelMessage("gone")],
            })

            assert.equal(state.overflowBoundEffects.suppressionCharge, 4242, "untouched by a valuation pass")
        })

        it("the charge reaches the projection base", () => {
            // The charge is only worth computing if it lands. Both terms are clamped
            // independently in `getProjectionBase`, so a suppression charge raises the base
            // on its own without needing a compression-undo charge beside it.
            const state = sealedPair()
            state.modelInputLimit = 1_000_000
            state.contextAwareness.lastTokenCount = 500_000
            state.contextAwareness.usableCapacity = 1_000_000
            const messages = [modelMessage("present")]
            applyManagement(state, fakeLogger(), config(), messages)

            const cfg = config()
            cfg.compactionAuto = false
            const projection = projectOverflow(state, cfg, messages, new Set<string>())
            assert.ok(projection, "the fixture projects")
            assert.equal(
                projection.components.baseTokens,
                500_000 + o200k().count(BIG),
                "base = reconciled count + the suppression charge",
            )
        })
    })

    // v1's own expectations (V tests/unrenderable-block-suppression.test.ts:576-583). 3.x drains the
    // report at `prepared` again (fu1 F-17; tests/host-v2-degrade-warning.test.ts compares the drain).
    it("the warning distinguishes exact restoration from legacy residual", () => {
        const text = buildUnrenderableBlocksWarning([1, 4])
        assert.match(text, /b1, b4/)
        assert.match(text, /source messages return/)
        assert.match(text, /may keep source messages omitted without its summary/)
        assert.match(text, /Nothing is deleted/)
        assert.match(text, /renders again as soon as its anchor message is present/)
    })
})

import { describe, it, before } from "node:test"
import assert from "node:assert/strict"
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
let composeCompressionJournal: any
let legacyOmitFloor: any
let buildUnrenderableBlocksWarning: any
let UnrenderableCompressionError: any
let buildRawMessageIndex: any
let defaultConfig: any
let deepCloneConfig: any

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
        composeCompressionJournal,
        legacyOmitFloor,
        buildUnrenderableBlocksWarning,
        UnrenderableCompressionError,
    } = await import("../lib/state/compress-journal.js"))
    ;({ buildRawMessageIndex } = await import("../lib/messages/active-representation.js"))
    ;({ defaultConfig, deepCloneConfig } = await import("../lib/config.js"))
})

/**
 * A REAL user message — one carrying an ordinary text part.
 *
 * The part is not decoration. `isIgnoredUserMessage` treats a partless message as ignored, so
 * `getLastUserMessage` returns null for it, and `filterCompressedRanges` needs that message as
 * the base for the synthetic it injects: with none it logs "No user message found for compress
 * summary" and injects NOTHING. Every fixture in this file was partless, so no summary had ever
 * rendered here — which the pre-existing assertions (doesNotThrow, an empty warning list) could
 * not detect, and which is exactly why the positive-capability assertions were added.
 */
function message(id: string): WithParts {
    return {
        info: { id, sessionID: "ses_f17", role: "user", time: { created: 1000 } },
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
    state.compressSummaries = summaries
    return state
}

const config = () => deepCloneConfig(defaultConfig)

/**
 * The model-facing bytes `applyManagement` left behind. Summaries are injected as synthetic
 * user messages, so serializing the transformed array is what actually answers "did this
 * render?" — the question `doesNotThrow` and an empty warning list cannot reach.
 */
const rendered = (messages: WithParts[]): string => JSON.stringify(messages)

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

    it("the warning names the residual rather than eliding it", () => {
        const text = buildUnrenderableBlocksWarning([1, 4])
        assert.match(text, /b1, b4/)
        assert.match(text, /temporarily unavailable/)
        // The legacy residual: covered messages stay compressed while the summary is hidden.
        assert.match(text, /stay compressed/)
        assert.match(text, /Nothing is deleted/)
        assert.match(text, /renders again as soon as its anchor message is present/)
    })
})

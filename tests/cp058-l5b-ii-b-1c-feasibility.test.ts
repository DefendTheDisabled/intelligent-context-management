/**
 * CP-ctx-058 L5b-ii-b-1c — DESIGN C's GATES, now asserted against the PRODUCTION pipeline.
 *
 * Design C values the whole staged queue in P by rendering TWO views and subtracting: the
 * before-view over current state, the after-view over `projectPostInstallState`'s real-install
 * projection.
 *
 * ⚠ THIS FILE NO LONGER CARRIES ITS OWN COPY OF THE PIPELINE. At the gate stage it reproduced
 * `cloneStateForValuation` / clone / prepare / project / render locally, because no production home
 * existed yet. That home is now `lib/tools/projection-queue-valuation.ts`, and a test that rebuilds
 * a producer's pipeline asserts a contract the producer never signed. Every case below drives
 * `renderProjectionValuationViews`.
 *
 * WHAT MOVED, STATED RATHER THAN QUIETLY DROPPED: the gate's `clones === 3` assertion is gone with
 * the local copy. It measured the COST UNIT of a shape §7.43 already measured, and the behavioural
 * property it stood for — that sharing the valuation state clone perturbs neither view — is now
 * structural in production (one state clone, shared by construction). What remains asserted is what
 * matters behaviourally: isolation (gate a), post-install forms per kind (gate b), bounded cost
 * (gate c).
 *
 * R-C1 — each render gets its own deep MESSAGE clone; neither ever receives the live
 * `output.messages`. `applyManagement` rewrites part bodies IN PLACE and rebuilds membership in
 * place, and the authoritative render at `hooks.ts:3073` consumes that same array AFTER the `:388`
 * gate runs, so handing it over would corrupt the request the step is about to send.
 *
 * R-C4/R-C5 — the before-view also renders over a CLONED STATE, and the whole valuation phase runs
 * against clones. A non-speculative render is CERTIFYING, so the before-view writes to the state it
 * renders FROM. Only on success does the caller run the live path; on DECLINE nothing live has
 * moved, so `managementActivityGeneration` cannot record an event that did not happen.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { join } from "node:path"
import { tmpdir } from "os"

process.env.XDG_DATA_HOME = join(tmpdir(), `icm-ii-b-1c-${process.pid}-${Date.now()}`)

import { createTestSessionState as createSessionState, TEST_ORDINARY_READING } from "./ordinary-epoch-fixture.js"
import { stageOperation } from "../lib/state/staged-queue.js"
import { buildOverflowProjectionTransaction } from "../lib/messages/overflow-currency.js"
import {
    ProjectionValuationError,
    cloneStateForValuation,
    projectionBindInputsFor,
    renderProjectionValuationViews,
    valueStagedQueueInProjectionCurrency,
} from "../lib/tools/projection-queue-valuation.js"
import { prepareStagedQueue, resolveAuthoredKey } from "../lib/state/staged-queue.js"
import { bindPreparedQueue } from "../lib/state/bind.js"
import { createCertifiedSiblingValuer } from "../lib/messages/certified-closure-valuation.js"
import { measureMessageTokenPairFor } from "../lib/tools/compress.js"
import type { SessionState } from "../lib/state/types.js"

let seq = 0
const nextPartId = () => `prt_iib1c${String(++seq).padStart(20, "0")}`

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
}

function makeConfig(): any {
    return {
        manageNotification: "off",
        manageNotificationType: "chat",
        protectedFilePatterns: [],
        protectedUserMessages: true,
        compactionAuto: false,
        contextAwareness: {
            enabled: true,
            hardFloor: { enabled: false, retentionPct: 0.5 },
            stepProtection: 0,
            promotion: { enabled: true },
        },
        tools: {
            settings: { protectedTools: [] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: [] },
            prune: { permission: "allow" },
        },
        stepProtection: { enabled: false, steps: 4 },
        commands: { enabled: true, protectedTools: [] },
    }
}

function toolPart(callID: string, output = "OUTPUT ".repeat(60)): any {
    return {
        id: nextPartId(),
        type: "tool",
        callID,
        tool: "read",
        state: { status: "completed", input: { filePath: `${callID}.txt` }, output },
    }
}

/**
 * AN AUTHORING TURN — the message whose tool calls a staged operation is authored BY.
 *
 * ⚠ WHY EVERY FIXTURE IN THIS FILE NEEDS ONE (§7.49 item 4, and the correction this round lands).
 * `stageOperation` writes the intent directly, so an op staged that way carries NO `authoredKey`;
 * `compileQueue`'s fail-closed authored-key gate then empties the queue and `bindPreparedQueue`
 * returns null (`bind.ts:1543`). Measured by probe at `a08e578`: `stagedOps=2,
 * commitBoundary=present, prepared.ops=2, authoredKeys=[null,null], bound=NULL`.
 *
 * That made every case here exercise an UNBOUND install — a path design C NO LONGER TAKES since
 * R-C6, which binds on the clone precisely so the projected install is the install the live path
 * performs. The gate was therefore asserting against a pipeline production had stopped running:
 * the premise-mismatch class that hid a total compound-ref preserve failure for nine days inside a
 * 2,300-test suite. Keys are minted by the PRODUCTION resolver `resolveAuthoredKey`, which scans
 * authoritative raw part order and fails closed on an absent, empty or ambiguous candidate set
 * (CB-3), so the bind is given the shape production gives it.
 *
 * `tokenized` is the one thing a caller must choose deliberately. An authoring turn carrying
 * provider tokens becomes the LAST TOKENIZED ASSISTANT, i.e. the anchor — which is correct where
 * the whole view should be pre-anchor, and WRONG for the partition case, whose entire point is
 * mass sitting after the anchor. So that case passes `tokenized: false` and keeps `a1` as its
 * anchor.
 */
function authoringTurn(id: string, created: number, tokenized = true): any {
    return {
        info: {
            id,
            role: "assistant",
            providerID: TEST_ORDINARY_READING.providerId,
            modelID: TEST_ORDINARY_READING.modelId,
            time: { created },
            ...(tokenized
                ? { tokens: { input: 1000, output: 200, reasoning: 0, cache: { read: 0, write: 0 } } }
                : {}),
        },
        parts: [
            { id: nextPartId(), type: "tool", callID: "authorP", tool: "prune", state: { status: "completed", input: {}, output: "staged" } },
            { id: nextPartId(), type: "tool", callID: "authorD", tool: "extract-distill", state: { status: "completed", input: {}, output: "staged" } },
            { id: nextPartId(), type: "step-finish" },
        ],
    }
}

function messages(): any[] {
    return [
        { info: { id: "u1", role: "user", time: { created: 100 } }, parts: [{ id: nextPartId(), type: "text", text: "do it" }] },
        {
            info: {
                id: "a1",
                role: "assistant",
                providerID: TEST_ORDINARY_READING.providerId,
                modelID: TEST_ORDINARY_READING.modelId,
                time: { created: 200 },
                tokens: { input: 1000, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
            },
            parts: [toolPart("c1"), toolPart("c2"), { id: nextPartId(), type: "step-finish" }],
        },
        authoringTurn("a-author", 300),
    ]
}

/**
 * A BOUND PROJECTION TRANSACTION, built through the real constructor.
 *
 * `renderProjectionValuationViews` resolves its counter from the transaction's own
 * `ProjectionCurrency` and from nothing else, so a fixture that hand-wrote one would be testing a
 * currency production never mints. `profile: null` takes the declared-incumbent arm, which for an
 * unqualified non-Claude route is BYTES — deterministic, and adequate for a view-difference claim.
 */
function bindTransaction(state: SessionState): void {
    state.overflowBoundEffects.transaction = buildOverflowProjectionTransaction({
        identity: {} as any,
        epoch: state.ordinaryCounterEpoch,
        ordinaryEpoch: state.ordinaryCounterEpoch,
        heldLegacy: false,
        base: 50_000,
        outgoing: {
            providerId: null,
            modelId: null,
            apiModelId: null,
            inputLimit: null,
            contextLimit: null,
        },
    })
}

function baseState(): SessionState {
    const state = createSessionState()
    state.sessionId = "ses_iib1c"
    state.modelContextLimit = 200_000
    state.contextAwareness.lastTokenCount = 50_000
    state.contextAwareness.lastUsagePct = 25
    state.contextAwareness.managementPhaseActive = true
    bindTransaction(state)
    return state
}

/**
 * A session with a sync prune (`c1`) and a sync extract-distill (`c2`) staged — AND BINDABLE.
 *
 * The view is a PARAMETER rather than rebuilt here, because the authored keys are resolved against
 * the very array the valuation will walk: `resolveAuthoredKey` reads that array's part order, so a
 * key minted against a different instance would name a part the bind cannot find.
 */
function seeded(view: any[], authorId = "a-author"): SessionState {
    const state = baseState()
    const pruneKey = resolveAuthoredKey(view, authorId, "prune", "authorP")
    const distillKey = resolveAuthoredKey(view, authorId, "extract-distill", "authorD")
    assert.ok(pruneKey && distillKey, "fixture: the production resolver minted both authored keys")
    stageOperation(state, {
        tool: "prune",
        callIDs: ["c1"],
        plannedDelta: 400,
        origins: new Map(),
        authoredKey: pruneKey,
    } as any)
    stageOperation(state, {
        tool: "extract-distill",
        callID: "c2",
        replacementText: "distilled",
        originalTokens: 500,
        replacementTokens: 20,
        plannedDelta: 480,
        origins: new Map(),
        authoredKey: distillKey,
    } as any)
    return state
}

/** Deep snapshot for the byte-identity control. `structuredClone` carries Map/Set faithfully. */
function snapshot(value: unknown): unknown {
    return structuredClone(value)
}

/** Which PATHS differ — the digest says "something moved"; this says what. */
function diffPaths(a: any, b: any, path = "", out: string[] = [], depth = 0): string[] {
    if (depth > 7 || out.length > 30 || a === b) return out
    if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
        out.push(`${path}: ${String(JSON.stringify(a)).slice(0, 70)} -> ${String(JSON.stringify(b)).slice(0, 70)}`)
        return out
    }
    if (a instanceof Map || b instanceof Map) {
        const as = a instanceof Map ? a.size : -1
        const bs = b instanceof Map ? b.size : -1
        if (as !== bs) out.push(`${path}: Map size ${as} -> ${bs}`)
        return out
    }
    if (a instanceof Set || b instanceof Set) {
        const as = a instanceof Set ? a.size : -1
        const bs = b instanceof Set ? b.size : -1
        if (as !== bs) out.push(`${path}: Set size ${as} -> ${bs}`)
        return out
    }
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
        diffPaths(a[k], b[k], path ? `${path}.${k}` : k, out, depth + 1)
    }
    return out
}

/**
 * Every ADDRESSABLE form in a rendered view: tool outputs by callID, text/reasoning by part id.
 *
 * Text parts are addressed too because a REGION lives inside a synthetic callback's text part — a
 * tool-only extractor would report "nothing changed" for both region kinds and the gate would pass
 * by blindness. That is the degenerate-instrument failure this plan has recorded repeatedly.
 */
function addressedForms(viewMessages: any[]): Map<string, string> {
    const forms = new Map<string, string>()
    for (const message of viewMessages) {
        for (const part of message.parts ?? []) {
            if (part?.type === "tool" && typeof part.callID === "string") {
                forms.set(`tool:${part.callID}`, String(part.state?.output ?? ""))
            } else if (
                (part?.type === "text" || part?.type === "reasoning") &&
                typeof part.text === "string"
            ) {
                forms.set(`part:${part.id}`, part.text)
            }
        }
    }
    return forms
}

/** Drive PRODUCTION, then read both views' addressable forms. */
function viewsOf(state: SessionState, msgs: any[], config = makeConfig()) {
    const views = renderProjectionValuationViews({
        state,
        config,
        logger: noopLogger,
        messages: msgs,
        compressionOmittedMessageIds: new Set<string>(),
        bind: projectionBindInputsFor(state, config, msgs),
    })
    return {
        views,
        before: addressedForms(views.beforeMessages),
        after: addressedForms(views.afterMessages),
    }
}

/** The addresses whose FORM differs between the two views. */
function changedAddresses(before: Map<string, string>, after: Map<string, string>): string[] {
    return [...before.keys()].filter((id) => after.has(id) && before.get(id) !== after.get(id)).sort()
}

// ================================================================================================
// Gate (a) — isolation
// ================================================================================================

/**
 * ⚠ R-C5 EXTENDED — this control now covers R-C6's CLONE-BIND, and it earned that claim.
 *
 * The valuation no longer only renders: it prepares AND BINDS on its clone. So prepare, bind, the
 * counter resolution and both renders all run inside this window, on both outcomes. That the window
 * genuinely reaches the clone-bind is not asserted here but DEMONSTRATED by history: when R-C6 first
 * hoisted a resolved currency, this control failed immediately on both cases with
 * `overflowBoundEffects.transaction.projectionBasisId: undefined -> "claude2"` — a write no earlier
 * landing could produce. The L5a hazard runs both ways, and this is the instrument that says which.
 */
describe("CP-ctx-058 ii-b-1c gate (a) — R-C5: the valuation phase never touches live state", () => {
    it("live SessionState and output.messages are byte-identical across a SUCCESSFUL valuation", () => {
        const msgs = messages()
        const live = seeded(msgs)
        const liveBefore = snapshot(live)
        const msgsBefore = snapshot(msgs)

        const { views, before, after } = viewsOf(live, msgs)

        // PREMISE: the valuation did real work, so byte-identity is not a no-op's truth.
        assert.ok(before.size > 0, "premise: the before-view rendered addressable forms")
        assert.ok(after.size > 0, "premise: the after-view rendered addressable forms")
        // ⚠ AND THAT THE WINDOW REACHES THE CLONE-BIND — a claim §7.48 made for this control that
        // its own fixture could not support. The prose said "this control now covers R-C6's
        // CLONE-BIND, and it earned that claim", justified by HISTORY (the `projectionBasisId`
        // incident). But no fixture in this file could bind, so every run of this case valued a
        // queue that compiled to nothing: the bind was never inside the window being digested.
        // History remains real evidence — the incident happened — but it is evidence about an
        // earlier tree, not about this assertion. Now the fixture binds, so the claim is the
        // fixture's own. Mutation `cv` (skip the clone-bind) must be visible from here.
        assert.ok(views.bound, "premise: the digested window CONTAINS a real clone-bind")

        // The digest says "something moved"; `diffPaths` says WHAT, folded into the failure message
        // rather than printed, so a regression names its own path. R-C6 needed exactly this: the
        // control fired with `overflowBoundEffects.transaction.projectionBasisId: undefined ->
        // "claude2"`, which located the hoisted currency resolution in one step instead of a hunt.
        assert.deepStrictEqual(
            live,
            liveBefore,
            `live SessionState must be byte-identical — moved: ${JSON.stringify(diffPaths(liveBefore, live))}`,
        )
        assert.deepStrictEqual(
            msgs,
            msgsBefore,
            `output.messages must be byte-identical — moved: ${JSON.stringify(diffPaths(msgsBefore, msgs))}`,
        )
    })

    it("and across a DECLINED one — a failed valuation leaves no trace either", () => {
        const msgs = messages()
        const live = seeded(msgs)
        // EP-E: a registered-looking profile the registry cannot resolve yields `unavailableCounter`,
        // whose every count throws. This is the production failure shape, not a stubbed throw.
        ;(live.overflowBoundEffects.transaction!.currency as any).profile = {
            profileId: "profile-that-cannot-resolve",
        }
        const liveBefore = snapshot(live)
        const msgsBefore = snapshot(msgs)

        // ⚠ THE PRICING ENTRY, NOT THE RENDER ONE, and the distinction is load-bearing rather than
        // incidental. `renderProjectionValuationViews` RESOLVES the counter but never invokes it;
        // every count happens in the arithmetic layer. A decline case driven through the render
        // alone would therefore pass while asserting nothing about counting failure — measured: it
        // did exactly that on the first run of this case.
        assert.throws(
            () =>
                valueStagedQueueInProjectionCurrency({
                    state: live,
                    config: makeConfig(),
                    logger: noopLogger,
                    messages: msgs,
                    compressionOmittedMessageIds: new Set<string>(),
                    bind: projectionBindInputsFor(live, makeConfig(), msgs),
                }),
            ProjectionValuationError,
            "premise: it declines",
        )

        assert.deepStrictEqual(
            live,
            liveBefore,
            `a DECLINE must leave live SessionState untouched — moved: ${JSON.stringify(diffPaths(liveBefore, live))}`,
        )
        assert.deepStrictEqual(
            msgs,
            msgsBefore,
            `a DECLINE must leave output.messages untouched — moved: ${JSON.stringify(diffPaths(msgsBefore, msgs))}`,
        )
    })

    it("POSITIVE CONTROL — the digest detects the mutations it is meant to catch", () => {
        const msgs = messages()
        const live = seeded(msgs)
        const liveBefore = snapshot(live)
        const msgsBefore = snapshot(msgs)

        live.contextAwareness.lastTokenCount = 99_999
        msgs[1].parts[0].state.output = "MUTATED"

        assert.notDeepStrictEqual(live, liveBefore, "control: a live-state mutation must be detected")
        assert.notDeepStrictEqual(msgs, msgsBefore, "control: a message mutation must be detected")
    })
})

// ================================================================================================
// Gate (b) — the projected-install render yields POST-INSTALL forms, per staged kind
// ================================================================================================

describe("CP-ctx-058 ii-b-1c gate (b) — SYNC kinds", () => {
    it("sync prune + sync extract-distill: the after-view differs exactly where the queue acts", () => {
        const msgs = messages()
        const { views, before, after } = viewsOf(seeded(msgs), msgs)

        // ⚠ PREMISE — THE PROJECTION ACTUALLY BOUND. Before this round every fixture here staged
        // without an `authoredKey`, so the queue compiled empty and this case was measuring an
        // UNBOUND install: the path R-C6 replaced. The sync kinds happen to survive that (only
        // block-removal and region effects are withheld when unbound), so the case passed while
        // asserting against a pipeline production no longer runs. Asserting the bind is what keeps
        // the result about the real path rather than about a coincidence of kind.
        assert.ok(views.bound, "premise: the production entry BOUND the queue on its clone")

        // PREMISE: both views carry the same addresses, so a difference is a FORM difference rather
        // than a membership difference. (Compress is the kind where membership moves; it has its own
        // case in `cp058-l5b-ii-b-projection-valuation.test.ts`.)
        assert.deepEqual(
            [...before.keys()].sort(),
            [...after.keys()].sort(),
            "premise: both views address the same forms",
        )

        assert.deepEqual(
            changedAddresses(before, after),
            ["tool:c1", "tool:c2"],
            "the after-view must differ exactly where the queue acts",
        )

        // And the DIRECTION is post-install, not merely "different".
        assert.ok(before.get("tool:c1")!.includes("OUTPUT"), "premise: before-view carries c1's raw body")
        assert.ok(!after.get("tool:c1")!.includes("OUTPUT"), "the after-view carries c1's pruned form")
        assert.match(after.get("tool:c2")!, /distilled/, "the after-view carries c2's replacement")
    })
})

/**
 * ⚠ THE UNCOVERED KINDS' SAFETY PROPERTY — established here because the gate remainder makes it
 * LOAD-BEARING, and because reasoning it is not establishing it.
 *
 * Gate (b) covers sync prune, sync extract-distill (above) and compress
 * (`cp058-l5b-ii-b-projection-valuation.test.ts`). Region prune, region extract-distill and block
 * prune are NOT covered — see §7.44, where the shortfall is named rather than rounded up.
 *
 * What makes that remainder BOUNDED rather than open-ended is the direction of its error. If a kind
 * fails to render a post-install difference, the two views are identical and the subtraction yields
 * ZERO — never a fabricated saving. The base is then under-adjusted, the projection stays HIGHER
 * than reality, and overflow withholds more than strictly necessary. That is the conservative
 * direction. The dangerous direction — claiming a saving that did not happen, under-projecting, and
 * producing an unsendable request — is the one the transport floor cannot absorb, and design C
 * cannot reach it for an unrendered kind, because there is nothing to subtract.
 *
 * This case pins that as a property of the arithmetic rather than a hope about the renderer.
 */
describe("CP-ctx-058 ii-b-1c — an unrendered queue credits ZERO, never a fabricated saving", () => {
    it("identical views yield a zero P figure on both anchor sides", () => {
        const state = baseState()
        const msgs = messages()
        // A queue whose target is absent from the conversation: prepare and install have nothing to
        // act on, so the after-view is the before-view. This models the shape an UNCOVERED kind
        // would take — a staged operation the render does not express.
        //
        // ⚠ AUTHORED, so the zero is the RENDER's answer rather than an empty compile's. Staged
        // without a key this op never reached an install at all, and "credits zero" was then true
        // for a reason that has nothing to do with the property being established.
        stageOperation(state, {
            tool: "prune",
            callIDs: ["call-that-is-not-in-this-conversation"],
            plannedDelta: 9_999,
            origins: new Map(),
            authoredKey: resolveAuthoredKey(msgs, "a-author", "prune", "authorP"),
        } as any)
        // MEASURED: the queue BINDS, and the zero below is therefore the projected install's own
        // answer about a target it could not find — not the silence of a queue that never compiled.
        // R-C7 makes the distinction load-bearing: a genuinely WITHHELD effect now REFUSES rather
        // than crediting zero, so this case is the only remaining route to a legitimate zero.
        assert.ok(
            viewsOf(state, msgs).views.bound,
            "premise: the unresolvable-target queue still binds, so the zero is the render's answer",
        )

        const valued = valueStagedQueueInProjectionCurrency({
            state,
            config: makeConfig(),
            logger: noopLogger,
            messages: msgs,
            compressionOmittedMessageIds: new Set<string>(),
            bind: projectionBindInputsFor(state, makeConfig(), msgs),
        })

        // PREMISE: the views are non-degenerate — real mass was priced on both sides. Two empty
        // views would make every figure below zero for the wrong reason entirely.
        assert.ok(valued.beforeTokens > 0, "premise: the before-view priced real mass")
        assert.ok(valued.afterTokens > 0, "premise: the after-view priced real mass")

        assert.equal(valued.preAnchorDelta, 0, "no rendered difference must credit nothing pre-anchor")
        assert.equal(valued.postAnchorDelta, 0, "and nothing post-anchor")
        assert.equal(valued.totalDelta, 0, "a staged plannedDelta of 9,999 must NOT reach the base")
        // The direction claim, stated as an assertion rather than a comment: the figure can never
        // exceed what the views justify, so it cannot over-credit the base.
        assert.ok(
            valued.totalDelta <= valued.beforeTokens - valued.afterTokens + 0,
            "the figure is the view difference and nothing else",
        )
    })
})

/**
 * THE ANCHOR PARTITION, on a conversation that actually HAS two sides.
 *
 * ⚠ THIS CASE EXISTS BECAUSE EVERY OTHER FIXTURE IN THIS CP IS BLIND TO IT. In `messages()` and in
 * the production fixture alike, the last tokenized assistant is the FINAL message, so `anchorIndex`
 * covers the whole conversation and `postAnchorDelta` is structurally 0. Against such a fixture,
 * charging the post-anchor half to the base changes nothing and mutation `cp` survives — an
 * assertion a mutation cannot break is not coverage, however many times it passes.
 *
 * So the conversation below puts a staged target AFTER the last tokenized assistant. The partition
 * is load-bearing: `hooks.ts` adjusts the transaction's base by the PRE-ANCHOR half only, because
 * the base covers the measured reading while the growth walk re-measures everything after it from
 * the post-apply view. Charging the post-anchor half to the base would double-count it against a
 * term that is about to observe the same change.
 */
describe("CP-ctx-058 ii-b-1c — the P effect is PARTITIONED at the anchor", () => {
    it("mass after the last tokenized assistant lands post-anchor, not in the base's half", () => {
        const state = baseState()
        const msgs: any[] = [
            { info: { id: "u1", role: "user", time: { created: 100 } }, parts: [{ id: nextPartId(), type: "text", text: "do it" }] },
            {
                info: {
                    id: "a1",
                    role: "assistant",
                    providerID: TEST_ORDINARY_READING.providerId,
                    modelID: TEST_ORDINARY_READING.modelId,
                    time: { created: 200 },
                    // THE ANCHOR: the last assistant message carrying a provider reading.
                    tokens: { input: 1000, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
                },
                parts: [toolPart("pre1"), { id: nextPartId(), type: "step-finish" }],
            },
            {
                // AFTER the anchor — growth. No `tokens`, so it cannot become the anchor itself.
                info: { id: "a2", role: "assistant", time: { created: 300 } },
                parts: [toolPart("post1"), { id: nextPartId(), type: "step-finish" }],
            },
            // ⚠ UNTOKENIZED DELIBERATELY. The authoring turn is what lets this queue BIND, but a
            // tokenized one would become the last tokenized assistant — i.e. the anchor — and the
            // whole conversation would collapse to pre-anchor, silently destroying the one property
            // this case exists to measure. `tokenized: false` keeps `a1` the anchor, so `post1`
            // stays on the growth side. The `postAnchorDelta > 0` premise below is what fails if
            // this ever drifts back.
            authoringTurn("a-author", 400, false),
        ]
        stageOperation(state, {
            tool: "prune",
            callIDs: ["pre1", "post1"],
            plannedDelta: 800,
            origins: new Map(),
            authoredKey: resolveAuthoredKey(msgs, "a-author", "prune", "authorP"),
        } as any)

        // PREMISE: the partition is measured over a BOUND projection, like every other case here.
        assert.ok(
            viewsOf(state, msgs).views.bound,
            "premise: the partitioned queue binds, so both halves describe a real install",
        )

        const valued = valueStagedQueueInProjectionCurrency({
            state,
            config: makeConfig(),
            logger: noopLogger,
            messages: msgs,
            compressionOmittedMessageIds: new Set<string>(),
            bind: projectionBindInputsFor(state, makeConfig(), msgs),
        })

        // PREMISE: BOTH sides carry real mass. If either were zero the partition claim below would
        // be satisfied by an absence rather than by a split, which is the degenerate form of this
        // assertion and the reason the case exists at all.
        assert.ok(valued.preAnchorDelta > 0, `premise: pre-anchor mass is real (${valued.preAnchorDelta})`)
        assert.ok(valued.postAnchorDelta > 0, `premise: post-anchor mass is real (${valued.postAnchorDelta})`)

        // THE DISCRIMINATOR: the base's half is strictly less than the whole. Mutation `cp` collapses
        // these two into one figure, and this is the assertion that catches it.
        assert.equal(
            valued.totalDelta,
            valued.preAnchorDelta + valued.postAnchorDelta,
            "the two halves must sum to the whole",
        )
        assert.ok(
            valued.preAnchorDelta < valued.totalDelta,
            "the base's half must EXCLUDE post-anchor mass — the growth walk owns that",
        )
    })
})

// ================================================================================================
// Gate (c) — the cost unit, measured
// ================================================================================================

/**
 * A SCALED view, and its shape is stated rather than implied: 120 assistant messages each carrying
 * 4 tool outputs of ~2.4 KB, i.e. 480 manageable outputs over ~1.2 MB of presented body. That is
 * the order of a large real session; it is synthesized rather than captured, so read any number
 * measured over it as an order-of-magnitude cost, not a benchmark.
 *
 * EXTRACTED so gate (c) and the bind-cost measurement below describe the SAME workload — two
 * timings over two differently-built views would not be comparable, and comparing them is the
 * whole point of quantifying the bind as a share.
 */
function scaledView(): any[] {
    const big: any[] = [
        { info: { id: "u1", role: "user", time: { created: 1 } }, parts: [{ id: nextPartId(), type: "text", text: "go" }] },
    ]
    for (let m = 0; m < 120; m++) {
        const parts: any[] = []
        for (let p = 0; p < 4; p++) parts.push(toolPart(`m${m}p${p}`, "BODY ".repeat(480)))
        parts.push({ id: nextPartId(), type: "step-finish" })
        big.push({
            info: {
                id: `a${m}`,
                role: "assistant",
                providerID: TEST_ORDINARY_READING.providerId,
                modelID: TEST_ORDINARY_READING.modelId,
                time: { created: 100 + m },
                tokens: { input: 1000, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
            },
            parts,
        })
    }
    return big
}

/**
 * The scaled view PLUS an authoring turn, so a queue staged over it can actually BIND.
 *
 * ⚠ TWO INSTRUMENT FINDINGS ABOUT THIS FILE'S FIXTURES, RECORDED RATHER THAN QUIETLY REPAIRED —
 * and neither is a product defect.
 *
 * 1. `seeded()` stages against `c1`/`c2`, which exist in `messages()` and NOT in `scaledView()`
 *    (whose call IDs are `m<N>p<N>`). Over the scaled view that queue resolves NOTHING.
 * 2. More fundamentally, NO fixture in this file can bind at all. `stageOperation` writes the
 *    intent directly, so its ops carry NO `authoredKey`; `compileQueue`'s fail-closed authored-key
 *    gate then empties the queue and `bindPreparedQueue` returns null (`bind.ts:1543`). Measured
 *    by probe: `stagedOps=2, commitBoundary=present, prepared.ops=2, authoredKeys=[null,null],
 *    bound=NULL`.
 *
 * Consequence for GATE (c), stated plainly: its figure is 3 clones + 2 renders over 480 outputs
 * with a queue that compiles to nothing — it contains NO prepare/bind work whatever. That does not
 * invalidate it (the renders walk the whole view either way, and bounding the render cost is what
 * gate (c) set out to do), but it is exactly why the bind's share could not be read off it. Gate
 * (c) is left precisely as measured.
 *
 * A key is minted here through the PRODUCTION resolver rather than hand-written, so the bind is
 * given the same shape production gives it: `resolveAuthoredKey` scans authoritative raw part
 * order and fails closed on an absent, empty or ambiguous candidate set (CB-3).
 */
function scaledViewWithAuthor(): any[] {
    return [
        ...scaledView(),
        {
            info: {
                id: "a-author",
                role: "assistant",
                providerID: TEST_ORDINARY_READING.providerId,
                modelID: TEST_ORDINARY_READING.modelId,
                time: { created: 100_000 },
                tokens: { input: 1000, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
            },
            parts: [
                { id: nextPartId(), type: "tool", callID: "authorP", tool: "prune", state: { status: "completed", input: {}, output: "staged" } },
                { id: nextPartId(), type: "tool", callID: "authorD", tool: "extract-distill", state: { status: "completed", input: {}, output: "staged" } },
                { id: nextPartId(), type: "step-finish" },
            ],
        },
    ]
}

/** A session whose staged queue targets the scaled view's own outputs AND carries authored keys. */
function seededForScaledView(view: any[]): SessionState {
    const state = baseState()
    const pruneKey = resolveAuthoredKey(view, "a-author", "prune", "authorP")
    const distillKey = resolveAuthoredKey(view, "a-author", "extract-distill", "authorD")
    assert.ok(pruneKey && distillKey, "fixture: the production resolver minted both authored keys")
    stageOperation(state, {
        tool: "prune",
        callIDs: ["m0p0"],
        plannedDelta: 400,
        origins: new Map(),
        authoredKey: pruneKey,
    } as any)
    stageOperation(state, {
        tool: "extract-distill",
        callID: "m0p1",
        replacementText: "distilled",
        originalTokens: 500,
        replacementTokens: 20,
        plannedDelta: 480,
        origins: new Map(),
        authoredKey: distillKey,
    } as any)
    return state
}

describe("CP-ctx-058 ii-b-1c gate (c) — the cost unit, measured", () => {
    it("three clones + two renders + prepare + bind on a scaled view", () => {
        // ⚠ RE-MEASURED THIS ROUND, AND THE PRIOR FIGURE IS SUPERSEDED RATHER THAN AMENDED.
        //
        // §7.49 recorded gate (c) honestly as containing NO prepare/bind work whatever: its queue
        // carried no `authoredKey`, so `compileQueue` emptied it and the timed unit was 3 clones +
        // 2 renders over a queue that compiled to nothing. That made the figure a render bound, not
        // a valuation bound — and it is why the bind's share had to be measured separately below.
        //
        // The fixture now stages through authored keys against a view that carries an authoring
        // turn, so the timed unit is the WHOLE production entry on the P != E path: clone,
        // before-render, prepare, BIND, project, after-render, price both sides. That is the unit
        // overflow actually pays.
        const big = scaledViewWithAuthor()
        const live = seededForScaledView(big)

        // PREMISE: the view is the size claimed, so the timing describes that workload. 480
        // manageable outputs plus the authoring turn's own two staging records — stated as the sum
        // rather than rounded to 480, because the bind walks the author's parts too.
        const outputCount = big.reduce(
            (n, msg) => n + (msg.parts ?? []).filter((x: any) => x?.type === "tool").length,
            0,
        )
        assert.equal(outputCount, 482, "premise: 480 scaled outputs + the authoring turn's 2")

        const started = process.hrtime.bigint()
        const { views, before } = viewsOf(live, big)
        const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6

        assert.ok(before.size >= 480, "premise: the before-view rendered the whole view")
        // ⚠ AND THE UNIT CONTAINS THE BIND. Without this the case could silently regress to timing
        // an empty compile again, reporting a smaller number that reads as an improvement.
        assert.ok(views.bound, "premise: the timed unit INCLUDES a real prepare + clone-bind")

        // The GATE is that the unit is bounded and attributable, not a fixed millisecond budget — a
        // threshold here would be a machine-speed assertion, which is not a property of the design.
        assert.ok(
            elapsedMs < 60_000,
            `cost unit must be bounded; measured ${elapsedMs.toFixed(1)} ms over ${outputCount} outputs`,
        )
        console.log(
            `[gate c] ${elapsedMs.toFixed(1)} ms — 3 clones + 2 renders + prepare + BIND, ` +
                `${outputCount} outputs (supersedes §7.49's render-only unit)`,
        )
    })
})

// ================================================================================================
// R-C6's REMAINING OBLIGATION — what the ADDED clone-bind costs
// ================================================================================================

/**
 * ⚠ THE ONE R-C6 OBLIGATION §7.48 LEFT UNQUANTIFIED, NOW MEASURED.
 *
 * R-C6 added one extra `bindPreparedQueue` on the P != E path — the clone-bind that turns the
 * projected install into the install the live path performs. §7.48 recorded its cost as "not
 * separately measured" and said so plainly rather than implying it was free. This measures it.
 *
 * ⚠ WHAT THIS CASE IS AND IS NOT. It is a COST measurement of one named function, so it calls that
 * function on production-shaped inputs directly. It is NOT a behavioural claim, and must not be
 * read as one: the behavioural contracts of the clone-bind are asserted against the PRODUCER in
 * `cp058-l5b-ii-b-projection-valuation.test.ts` (`views.bound` is exposed precisely so those
 * assertions never reconstruct the pipeline — the premise-mismatch class that hid a total
 * compound-ref preserve failure for nine days). Reconstructing the inputs here is legitimate only
 * because nothing here asserts what the bind DECIDES.
 *
 * Both figures come from ONE run over ONE view on one machine state, so the SHARE is meaningful
 * even though neither absolute is a benchmark.
 */
describe("CP-ctx-058 R-C6 — the added clone-bind's cost, as a share of the unit", () => {
    it("binds the prepared queue on a scaled view and reports its share of the whole valuation", () => {
        // The same 480-output workload as gate (c), plus one authoring turn so the queue binds.
        const big = scaledViewWithAuthor()

        // The WHOLE unit first, through the production entry: 3 clones + 2 renders + the bind.
        const live = seededForScaledView(big)
        const wholeStart = process.hrtime.bigint()
        const whole = viewsOf(live, big)
        const wholeMs = Number(process.hrtime.bigint() - wholeStart) / 1e6
        assert.ok(whole.before.size >= 480, "premise: the production entry rendered the whole view")
        assert.ok(whole.views.bound, "premise: the production entry DID bind — the cost being shared is real")

        // The BIND alone, on the same workload. A fresh state so the measurement is not taken over
        // a clone the previous run already warmed.
        const forBind = seededForScaledView(big)
        const config = makeConfig()
        const clone = cloneStateForValuation(forBind)
        const prepared = prepareStagedQueue(
            clone,
            big,
            noopLogger,
            measureMessageTokenPairFor(clone, new Set<string>()),
        )
        const inputs = projectionBindInputsFor(forBind, config, big)
        assert.ok(inputs.commitBoundary, "premise: a request tail resolves, so the bind has work to do")

        const bindStart = process.hrtime.bigint()
        const bound = bindPreparedQueue({
            state: clone,
            messages: big,
            prepared,
            currency: inputs.resolveCurrency(clone),
            commitBoundary: inputs.commitBoundary,
            countSummaryTokens: inputs.countSummaryTokens,
            countLegacySummaryTokens: inputs.countLegacySummaryTokens,
            valueCertifiedSiblings: createCertifiedSiblingValuer(clone, big),
            path: "overflow-preflight",
            logger: noopLogger,
        })
        const bindMs = Number(process.hrtime.bigint() - bindStart) / 1e6

        // ⚠ PREMISE: THE BIND DID WORK. A bind that returned nothing would time at ~0 ms and read
        // as "free" — the degeneracy that makes a cost measurement meaningless. This is the
        // non-zero premise the same suite asserts before every equality.
        assert.ok(bound, "premise: the bind produced a commit rather than nothing")

        // NO MILLISECOND THRESHOLD, for gate (c)'s own reason: a budget here asserts machine speed,
        // which is not a property of the design. The claim is that the added cost is BOUNDED and
        // ATTRIBUTABLE, and that it is a minor share of a unit already measured and accepted.
        assert.ok(
            bindMs < 60_000 && wholeMs < 60_000,
            `both must be bounded (bind ${bindMs.toFixed(1)} ms, whole ${wholeMs.toFixed(1)} ms)`,
        )
        console.log(
            `[R-C6 bind cost] ${bindMs.toFixed(1)} ms bind vs ${wholeMs.toFixed(1)} ms whole unit ` +
                `= ${((bindMs / wholeMs) * 100).toFixed(1)}% of the valuation, over 480 outputs ` +
                `(P != E path only; E = P steps never reach it)`,
        )
    })
})

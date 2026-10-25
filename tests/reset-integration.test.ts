import { describe, it, before } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, readdirSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { RESET } from "../lib/prompts/_codegen/reset.generated.js"
import { CP073_PROVENANCE } from "./cp073-prompt-fences.js"
import { establishTestOrdinaryEpoch, establishTestAcceptedReading, TEST_ORDINARY_READING } from "./ordinary-epoch-fixture.js"

// ================================================================
// CP-036 — REAL-CALLER reset integration.
//
// The §13.5 fidelity audit's central finding (F-02) is that CP-036's load-bearing behaviour was
// represented by pure-helper tests and source scans: no fixture ran a reset through
// `applyQueueOnOverflowPreflight` or `createExecuteTool`. A helper fixture cannot discriminate
// between the two apply paths — which is exactly how U-4's two-path arithmetic claim survived
// review (design audit F-2). This file drives the real callers.
// ================================================================

let createSessionState: any
let stageOperation: any
let applyQueueOnOverflowPreflight: any
let applyOverflowProtection: any
let insertManagementContext: any
let buildOverflowDirectiveText: any
let createExecuteTool: any
let createSystemPromptHandler: any
let computeUsableCapacity: any
// CP-ctx-058 §5.3 step 4 — the two producers `stagePostAnchorAdditiveCompress` must agree with.
let addCompressedBlockHeader: any
let countBody: any
let activeOrdinaryCounter: any
let appendResetMethod: any
let renderResetMethodBlock: any
let estimatePostAnchorGrowth: any

before(async () => {
    const stateModule = await import("../lib/state/state.js")
    createSessionState = () => establishTestOrdinaryEpoch(stateModule.createSessionState())
    ;({ stageOperation } = await import("../lib/state/staged-queue.js"))
    ;({ applyQueueOnOverflowPreflight, createSystemPromptHandler } = await import(
        "../lib/hooks.js"
    ))
    ;({ applyOverflowProtection, buildOverflowDirectiveText } = await import(
        "../lib/messages/overflow-protection.js"
    ))
    ;({ insertManagementContext } = await import(
        "../lib/messages/inject.js"
    ))
    ;({ createExecuteTool } = await import("../lib/tools/execute.js"))
    ;({ computeUsableCapacity } = await import("../lib/hooks.js"))
    ;({ addCompressedBlockHeader } = await import("../lib/tools/compress-utils.js"))
    ;({ countBody, activeOrdinaryCounter } = await import("../lib/state/ordinary-accounting.js"))
    ;({ appendResetMethod, renderResetMethodBlock } = await import("../lib/messages/reset-carrier.js"))
    ;({ estimatePostAnchorGrowth } = await import("../lib/state/post-management-baseline.js"))
})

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
        compactionAuto: false,
        contextAwareness: {
            enabled: true,
            mode: "optimize",
            thresholds: { advisory: 0, managementPhase: 90, critical: 94 },
            accumulationInterval: { cyclic: 0, optimize: 150_000 },
            assessmentStepLimit: 6,
            promotion: { enabled: true },
            reset: { enabled: true, cyclicTriggerCount: 4 },
            sunsetSteps: 6,
            stepProtection: 0,
            modeAutoThreshold: 300_000,
            modelModes: {},
            agentModes: {},
            disabledAgents: [],
            // The FULL production shape. An `{ enabled: true }` stub leaves `triggerThreshold`
            // null, and `projected <= null` coerces to `projected <= 0` — false — so the
            // projection silently falls through to the withholding path, which calls
            // `enterOverflowPhase` and RE-OPENS the phase. That makes the licence claim true
            // again and the F-1 chain unreachable: the fixture would have "passed" by never
            // reaching the state it exists to test.
            overflowProtection: {
                enabled: true,
                // D-01: the trigger is `effectiveBoundary - safetyMargin`
                // (`overflow-protection.ts:700`). With a 250,000 boundary these put the trigger
                // at 190,000, BELOW the 90%-of-usable management threshold (196,200) — which is
                // what lets one reachable state sit above the overflow trigger and above the
                // management threshold at once. Both values are ordinary config: the degradation
                // guard (`:434-435`) trips only when safetyMargin, or safetyMargin +
                // operationalRoom, reaches the boundary, and 72,000 < 250,000.
                safetyMargin: 60_000,
                operationalRoom: 12_000,
                deprioritizeBelowTokens: 100,
                maxWithheldOutputs: 16,
                reRunSafeTools: ["read", "grep", "glob", "list"],
                excludedTools: [],
            },
        },
        tools: {
            settings: { protectedTools: ["task", "write"] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: ["task"] },
            prune: { permission: "allow" },
        },
        protectedFilePatterns: [],
        protectedUserMessages: true,
        hostPermissions: { agentToolPermissions: new Map() },
    }
}

const simpleRawByState = new WeakMap<object, any[]>()
const anchoredRawByState = new WeakMap<object, any[]>()

function acceptResetReading(state: any, raw: any[]): void {
    const reading = raw.find((m) => m.info.id === "a1")
    Object.assign(reading.info, { providerID: TEST_ORDINARY_READING.providerId,
        modelID: TEST_ORDINARY_READING.modelId })
    reading.info.tokens.input = state.contextAwareness.lastTokenCount - reading.info.tokens.output
    establishTestAcceptedReading(state, reading)
}

function messages(state: any): any[] {
    const cached = simpleRawByState.get(state)
    if (cached) return cached
    const raw = [
        {
            info: { id: "u1", sessionID: "ses_ri", role: "user", time: { created: 100 } },
            parts: [{ type: "text", text: "go", id: "u1p", messageID: "u1", sessionID: "ses_ri" }],
        },
        {
            info: {
                id: "a1",
                sessionID: "ses_ri",
                role: "assistant",
                time: { created: 200 },
                tokens: { input: 900, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
            },
            // The prunable `c1` MUST exist here. `seededWithQueue` stages a prune over it, and an
            // op whose targets resolve to no message index is classified POST-anchor — so without
            // this part `preAnchorDelta` is 0 and the overflow apply recovers nothing. Under the
            // superseded geometry that went unnoticed, because 246,000 of 400,000 was already far
            // below the management threshold and the reset completed without needing recovery at
            // all. On reachable geometry the fixture has to actually cross the boundary, which is
            // the behaviour it exists to demonstrate. Same defect class as the predecessor probe.
            parts: [
                { type: "step-start", id: "ss1-earlier" },
                toolPart("c1"),
                { type: "step-finish", id: "sf1-earlier" },
                { type: "step-start", id: "ss1-final" },
                { type: "step-finish", id: "sf1", messageID: "a1", sessionID: "ses_ri" },
            ],
        },
    ]
    acceptResetReading(state, raw)
    simpleRawByState.set(state, raw)
    return raw
}

function collectInjectedText(msgs: any[]): string {
    let out = ""
    for (const m of msgs) {
        for (const p of m.parts || []) {
            if (typeof p.text === "string") out += "\n" + p.text
            if (p.state && typeof p.state.output === "string") out += "\n" + p.state.output
        }
    }
    return out
}

// ================================================================
// D-01 — REACHABLE capacity geometry, derived from the shipping helper
// ================================================================
//
// The superseded fixtures set `modelContextLimit = 250,000` with `usableCapacity = 400,000`.
// That tuple is not producible by the runtime: `computeUsableCapacity` (`hooks.ts:985`) is the
// single derivation point, returning `context - output` for a non-input model and
// `input - reserve` for an input-limited one — so usable capacity is always BELOW the
// applicable ceiling, never 150,000 above it. The tests invoked the real callers and would have
// failed on opposite assertions, but they established the partition arithmetic only in a state
// the runtime cannot reach, which is not production-path evidence.
//
// Everything below is derived rather than asserted, so the numbers cannot drift from the
// helper: change the model shape and the capacity follows.

/** A non-input (Anthropic-shaped) model. `modelInputLimit` stays unset. */
const MODEL_LIMIT = { limit: { context: 250_000, output: 32_000 } }

const SAFETY_MARGIN = 60_000 // must match `makeConfig().contextAwareness.overflowProtection`

/** With `compactionAuto: false`, `getEffectiveInputBoundary` returns `getDisplayCeiling`. */
const BOUNDARY = MODEL_LIMIT.limit.context // 250,000 — no input limit set
const TRIGGER = BOUNDARY - SAFETY_MARGIN // 190,000 (`overflow-protection.ts:700`)

/**
 * DERIVED FROM THE SHIPPING HELPER — deliberately NOT a local re-implementation of
 * `context - output`. Re-implementing the formula here would reproduce exactly the defect that
 * let U-4's false arithmetic survive review: a fixture that computes what it means to verify
 * cannot detect the runtime computing something else. `computeUsableCapacity` is imported in
 * `before()`, so this is a function rather than a const — every caller runs inside a test.
 */
function usableCapacity(): number {
    return computeUsableCapacity(MODEL_LIMIT)
}

/** 90% of usable — the management threshold `makeConfig()` configures. 196,200. */
function mgmtThreshold(): number {
    return usableCapacity() * 0.9
}

/**
 * The runtime invariant every constructed capacity state must satisfy: usable capacity sits at
 * or below the applicable ceiling. This is the guard D-01 asks for — a fixture that asserts an
 * unreachable tuple now fails loudly instead of silently proving nothing.
 */
function assertReachableCapacity(state: any, label: string): void {
    const ceiling = state.modelInputLimit || state.modelContextLimit
    const usable = state.contextAwareness.usableCapacity
    assert.ok(
        usable > 0 && ceiling > 0,
        `${label}: capacity state must be populated (usable=${usable}, ceiling=${ceiling})`,
    )
    assert.ok(
        usable <= ceiling,
        `${label}: usableCapacity ${usable} exceeds the ceiling ${ceiling} — the runtime cannot produce this state`,
    )
}

describe("CP-036 D-01 — fixture validity: constructed capacity states must be reachable", () => {
    // The class-closing guard. Three unfaithful fixtures were caught by probe in the previous
    // lane and a fourth shipped anyway — one asserting `modelContextLimit = 250,000` with
    // `usableCapacity = 400,000`, which the runtime cannot produce. Catching these by inspection
    // does not scale; this makes the invariant mechanical.

    it("usable capacity is DERIVED from the shipping helper, not hand-written", () => {
        // If a future change alters `computeUsableCapacity`, this fixture follows it rather than
        // silently disagreeing. Also pins the concrete value so the geometry comments stay true.
        assert.equal(usableCapacity(), computeUsableCapacity(MODEL_LIMIT))
        assert.equal(usableCapacity(), 218_000, "250,000 context − 32,000 output")
        assert.equal(mgmtThreshold(), 196_200, "90% of usable")
    })

    it("the trigger sits BELOW the management threshold, which is what makes the state reachable", () => {
        // The whole opposite-verdict demonstration depends on this ordering. If a future config
        // change inverted it, the C-16/F-1 fixtures would stop exercising what they claim.
        assert.ok(
            TRIGGER < mgmtThreshold(),
            `trigger ${TRIGGER} must sit below the management threshold ${mgmtThreshold()}`,
        )
        assert.equal(TRIGGER, 190_000)
    })

    it("every fixture factory produces a state the runtime could actually reach", () => {
        assertReachableCapacity(seededWithQueue(true), "seededWithQueue(reset)")
        assertReachableCapacity(seededWithQueue(false), "seededWithQueue(capacity)")
        assertReachableCapacity(u4State(), "u4State")
    })

    it("POSITIVE CONTROL: the superseded tuple is REJECTED by the guard", () => {
        // Without this, "every fixture is reachable" could hold because the guard never fails.
        // This is the exact tuple the closing delta audit flagged.
        const impossible = u4State()
        impossible.modelContextLimit = 250_000
        impossible.contextAwareness.usableCapacity = 400_000

        assert.throws(
            () => assertReachableCapacity(impossible, "superseded"),
            /exceeds the ceiling/,
            "a usable capacity above the model ceiling must fail loudly",
        )
    })

    it("POSITIVE CONTROL: an unpopulated capacity state is rejected too", () => {
        // The other way a fixture can prove nothing — asserting against zeros.
        const empty = u4State()
        empty.contextAwareness.usableCapacity = 0

        assert.throws(() => assertReachableCapacity(empty, "empty"), /must be populated/)
    })
})

/**
 * A session whose projection sits ABOVE the overflow trigger — the only condition under which
 * `applyQueueOnOverflowPreflight` auto-applies at all (`hooks.ts:296` returns null on
 * `projected <= triggerThreshold`) — while ALSO sitting at or above the management threshold, so
 * a successful nonempty apply can carry it below and complete an active reset (§6.1).
 *
 * Reachable because the trigger and the management threshold use different bases: the trigger is
 * `boundary - safetyMargin` (250,000 - 60,000 = 190,000) while the threshold is 90% of *usable*
 * (196,200). No impossible tuple is required — only a configured safety margin wide enough to
 * put the trigger under the threshold.
 */
function seededWithQueue(reset: boolean): any {
    const state = createSessionState()
    state.sessionId = "ses_ri"
    state.agentName = "test-agent"
    state.modelContextLimit = MODEL_LIMIT.limit.context
    state.contextAwareness.usableCapacity = usableCapacity()
    state.contextAwareness.lastTokenCount = 196_500 // 90.1% of usable; above trigger 190,000
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    state.resolvedMode = "optimize"
    state.phaseReason = reset ? "in-session-reset" : "capacity-threshold"
    state.resetActive = reset
    state.allPromoted = reset
    messages(state)
    stageOperation(state, {
        tool: "prune",
        callIDs: ["c1"],
        plannedDelta: 400,
        origins: new Map(),
    } as any)
    return state
}

const LICENSED = "Management tools are licensed; `<context-topology>` reports what your context holds and `icm-cmd enumerate` names its occurrences."
const CLOSED =
    "The reset completed and this management phase closed; ordinary management authority resumes from the transformed context."

// ================================================================
// F-1 — a site-(a) overflow completion must not claim licensure
// ================================================================

describe("CP-036 site-(a) overflow completion — REAL caller (C-04, first half of F-1's chain)", () => {
    it("a reset queue applied by the preflight completes the reset and CLOSES the phase", () => {
        const state = seededWithQueue(true)
        const applied = applyQueueOnOverflowPreflight(
            state,
            makeConfig(),
            noopLogger,
            messages(state),
            new Set<string>(),
        )

        assert.ok(applied, "precondition: the projection was over trigger, so the queue applied")
        assert.equal(applied.opCount, 1)
        assert.equal(state.resetCount, 1, "site (a) recorded the completion")
        assert.equal(state.resetActive, false)
        assert.equal(state.allPromoted, false)
        assert.equal(
            state.contextAwareness.managementPhaseActive,
            false,
            "completion closes the phase INSIDE the preflight — the state F-1 turns on",
        )
        assert.equal(
            state.overflowQueueAppliedThisStep?.completedReset,
            true,
            "§6.4: the marker survived completion because it is assigned after it",
        )
    })

    it("CONTROL: the same apply without a reset leaves the phase open and records no completion", () => {
        // `resetActive` is the only difference. Without it nothing closes the phase, which is
        // why this state could not arise before CP-036.
        const state = seededWithQueue(false)
        const applied = applyQueueOnOverflowPreflight(
            state,
            makeConfig(),
            noopLogger,
            messages(state),
            new Set<string>(),
        )

        assert.ok(applied, "the queue still applies")
        assert.equal(state.resetCount, 0)
        assert.equal(state.contextAwareness.managementPhaseActive, true)
        assert.equal(state.overflowQueueAppliedThisStep?.completedReset, false)
    })
})

describe("CP-036 F-1 — the directive must not claim licensure against a closed phase", () => {
    // The second half of F-1's chain, driven at the surface the fix changes. The state fed in
    // here is exactly the state the real preflight produces above: phase closed, marker present
    // with `completedReset: true`.
    const directiveFor = (phaseActive: boolean, completedReset: boolean): string => {
        const state = createSessionState()
        state.sessionId = "ses_ri"
        state.modelContextLimit = 250_000
        state.contextAwareness.managementPhaseActive = phaseActive
        state.overflowQueueAppliedThisStep = { opCount: 1, totalDelta: 400, completedReset }
        state.lastOverflowProjection = { headroomAfter: 5_000 } as any
        return buildOverflowDirectiveText(state, makeConfig())
    }

    it("does NOT claim tools are licensed when the phase is closed", () => {
        assert.ok(
            !directiveFor(false, true).includes(LICENSED),
            "F-1: ICM must not tell the agent tools are licensed when a call would throw",
        )
    })

    it("says instead what is true — the reset completed, ordinary authority resumes", () => {
        // Remedy (c): the closing line is made conditional, not deleted. Suppressing it would
        // discard the completion disclosure, which is the marker's whole purpose.
        assert.ok(directiveFor(false, true).includes(CLOSED))
    })

    it("does not invite a management call that would hard-fail", () => {
        // The finding names BOTH false claims. Repairing only the closing line would leave the
        // directive still saying "Recover capacity ... with extract-distill, compress, or
        // prune" against a phase where every such call throws.
        const text = directiveFor(false, true)
        assert.ok(
            !text.includes("Recover capacity if possible with extract-distill, compress, or prune"),
            "no invitation to call a management tool while the phase is closed",
        )
        assert.ok(text.includes("no management phase is open"), "and the agent is told why")
    })

    it("CONTROL: with the phase OPEN the licence claim is correct and still renders", () => {
        // Without this the three negatives could all pass because the directive changed shape
        // or stopped rendering. `managementPhaseActive` is the only variable.
        const text = directiveFor(true, true)
        assert.ok(text.includes(LICENSED), "the licence claim renders when it is true")
        assert.ok(!text.includes(CLOSED), "and the closed-phase line does not")
    })

    it("CONTROL: the directive renders at all, and carries §7.4's reset disclosure", () => {
        // Discriminates "absent because fixed" from "absent because nothing rendered".
        const text = directiveFor(false, true)
        assert.ok(text.includes("OVERFLOW-THRESHOLD"), "the directive rendered")
        assert.ok(
            text.includes("The staged reset queue applied and reset elevation closed"),
            "and it carries §7.4's reset-completion disclosure",
        )
    })
})

// ================================================================
// C-16 / design F-2 — U-4's non-positive-delta applies, through BOTH real callers
// ================================================================

/**
 * The message shape U-4 needs, and the reason the earlier probe could not build it.
 *
 * `preAnchorDelta` is accumulated by `isPreAnchorOperation`, which resolves each op's TARGET
 * MESSAGE INDEXES and asks whether they all sit at or before
 * `findLastTokenizedAssistantIndex(messages)`. Two facts follow, both established by probe:
 *
 *  1. The anchor is a property of the MESSAGES ALONE — the last assistant message carrying
 *     `output > 0 || reasoning > 0`. It does not consult the post-management baseline. The
 *     succession handoff recorded an armed baseline as the blocker for this fixture; that
 *     premise is false, and the real obstruction was fixture shape.
 *  2. An op whose targets resolve to NO index is classified post-anchor
 *     (`indexes.length > 0 && …`). The earlier probe staged a prune over `c1` while no message
 *     carried a `c1` tool part, so it measured `preAnchorDelta = 0` and read that as a property
 *     of the mechanism rather than of the fixture.
 *
 * A third trap sits one layer out: `resolveRequestTailBoundary` (CB-4) returns null if ANY part
 * of the newest message lacks an `id`, and the overflow preflight then declines to apply at all
 * — returning null while every assertion about "what the apply did" reads as a clean absence.
 * Hence the `id` on every part below.
 *
 * Layout: u1(0) · a1(1, tokenized, carries the prunable `c1`) · a2(2, untokenized, the compress
 * range). The anchor is a1, so a prune over `c1` is PRE-anchor and a compress over `a2` is POST.
 */
function toolPart(callID: string, tool = "read"): any {
    return {
        type: "tool",
        id: `p-${callID}`,
        callID,
        tool,
        state: {
            status: "completed",
            input: { filePath: `${callID}.txt` },
            output: "TOOL OUTPUT ".repeat(200),
        },
    }
}

function anchoredMessages(state: any): any[] {
    const cached = anchoredRawByState.get(state)
    if (cached) return cached
    const raw = [
        {
            info: { id: "u1", sessionID: "ses_ri", role: "user", time: { created: 100 } },
            parts: [{ type: "text", text: "go", id: "u1p", messageID: "u1", sessionID: "ses_ri" }],
        },
        {
            info: {
                id: "a1",
                sessionID: "ses_ri",
                role: "assistant",
                time: { created: 200 },
                tokens: { input: 900, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
            },
            parts: [
                { type: "step-start", id: "ss1-earlier" },
                toolPart("c1"),
                // A SECOND pre-anchor prunable, so a reset can apply twice without the first
                // apply's target being already-managed. The carry-transfer assertions (C-09/10/11)
                // need exactly that: two successive applies on one live reset.
                toolPart("c3"),
                { type: "step-finish", id: "sf1-earlier" },
                { type: "step-start", id: "ss1-final" },
                { type: "step-finish", id: "sf1", messageID: "a1", sessionID: "ses_ri" },
            ],
        },
        {
            info: { id: "a2", sessionID: "ses_ri", role: "assistant", time: { created: 300 },
                providerID: TEST_ORDINARY_READING.providerId, modelID: TEST_ORDINARY_READING.modelId },
            parts: [
                toolPart("c2"),
                {
                    type: "tool",
                    id: "p-exec",
                    callID: "c-exec",
                    tool: "execute-management",
                    state: { status: "completed", input: {}, output: "" },
                },
                { type: "step-finish", id: "sf2", messageID: "a2", sessionID: "ses_ri" },
            ],
        },
    ]
    acceptResetReading(state, raw)
    anchoredRawByState.set(state, raw)
    return raw
}

function readingGrowth(state: any): number {
    const raw = anchoredMessages(state)
    return estimatePostAnchorGrowth(state, raw, {
        active: true, baselineCount: U4_COUNT, baselineUsagePct: 80,
        anchorMessageId: "a1", anchorCreatedAt: 200, overflowReasoningCarry: 0,
    }, new Set(), activeOrdinaryCounter(state), true)
}

/**
 * REACHABLE geometry (D-01). Usable capacity is derived — 218,000 — so the 90% management
 * threshold sits at 196,200 and the overflow trigger at 190,000. `U4_COUNT` 200,000 is therefore
 * simultaneously ABOVE the management threshold (91.7% — capacity binds, so completion has a
 * boundary to cross) and ABOVE the overflow trigger (so the preflight auto-applies). Both
 * conditions hold in a state the runtime can actually produce.
 */
const U4_COUNT = 200_000

function u4State(): any {
    const state = createSessionState()
    state.sessionId = "ses_ri"
    state.agentName = "test-agent"
    state.modelContextLimit = MODEL_LIMIT.limit.context
    state.contextAwareness.usableCapacity = usableCapacity()
    state.contextAwareness.lastTokenCount = U4_COUNT
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    state.resolvedMode = "optimize"
    state.phaseReason = "in-session-reset"
    state.resetActive = true
    state.allPromoted = true
    anchoredMessages(state)
    return state
}

/** A prune over the PRE-anchor `c1`. `plannedDelta > 0` is recovery. */
function stagePreAnchorPrune(state: any, plannedDelta: number): void {
    stageOperation(state, {
        tool: "prune",
        callIDs: ["c1"],
        plannedDelta,
        origins: new Map(),
    } as any)
}

/**
 * The block ID an empty `u4State` session allocates for its first compress. The committed
 * summary's header and footer carry it, so the premise below is stated against this ID and
 * `assertAdditiveCompressPremise` re-checks it against what the apply actually allocated.
 */
const U4_FIRST_BLOCK_ID = 1

/**
 * Genuinely ~10K of summary text. It is REAL rather than declared for the reason recorded on
 * `stagePostAnchorAdditiveCompress` below.
 */
const ADDITIVE_SUMMARY = "NET ADDITIVE SUMMARY LINE ".repeat(1_150)

/**
 * A compress over the POST-anchor `a2` whose summary is LARGER than what it removes — the
 * net-additive shape design audit F-2 names, and the reason `totalDelta` and `preAnchorDelta`
 * can carry opposite signs.
 *
 * ⚠ FIXTURE PREMISE, RE-DERIVED (CP-ctx-058 §5.3 step 4). This helper used to declare
 * `newSummaryTokens = |plannedDelta| + 100` — 9,100 for the −9,000 case — over an
 * `expandedSummary` of `"S".repeat(400)`, which the session's own counter values at ~222. The
 * declared placeholder was therefore ~8,878 tokens larger than the bytes the apply actually
 * commits, a state live staging cannot produce: `compress.ts:774–808` derives `newSummaryTokens`
 * by counting `addCompressedBlockHeader(…, expandedSummary)`, so declared and committed differ in
 * production only by the block ID's digits.
 *
 * The divergence was INVISIBLE until an apply denominated itself in committed bytes, at which
 * point these cases reported the −8,878 correction as though it were the queue's own arithmetic
 * (`totalDelta` −1,000 → 7,878) and one of them flipped its reset verdict. The defect was the
 * fixture's, not the production change's — technique 6, `context-management:1048`: assert the
 * fixture's own premise so a malformed fixture fails as a fixture.
 *
 * So the summary is now genuinely large and the declared figures are COMPUTED FROM IT, in both
 * currencies, through the same counters the two application routes use. `plannedDelta` — the only
 * quantity these cases are actually about — is preserved exactly by deriving `liveRemoved` from
 * it rather than fixing it at 100: `liveRemoved − newSummaryTokens` is `plannedDelta` by
 * construction, in both currencies, so every delta, partition and boundary verdict below is
 * unchanged while the correction is ZERO instead of fictional.
 */
function stagePostAnchorAdditiveCompress(state: any, plannedDelta: number): void {
    const committed = addCompressedBlockHeader(U4_FIRST_BLOCK_ID, ADDITIVE_SUMMARY)
    const ordinarySummary = countBody(activeOrdinaryCounter(state), committed)
    const legacySummary = countBody(state.ordinaryCounters.legacy, committed)
    // PREMISE: the summary is large enough that a net-additive compress still removes a positive
    // amount. A counter or text change that broke this would otherwise stage a negative
    // `liveRemoved` and read as a production defect rather than fixture drift.
    assert.ok(
        ordinarySummary + plannedDelta > 0 && legacySummary + plannedDelta > 0,
        `PREMISE: the committed summary (${ordinarySummary}/${legacySummary}) exceeds |${plannedDelta}|`,
    )
    // The declared gross removal must actually exist AFTER the reading. A large summary alone
    // cannot justify a debit of a smaller raw tail. Price that tail, rather than weakening the guard.
    const body = anchoredMessages(state).find((m) => m.info.id === "a2").parts
        .find((p: any) => p.type === "tool" && p.callID === "c2").state
    body.output = ""
    const fixedGrowth = readingGrowth(state)
    const bodyTokens = ordinarySummary + plannedDelta - fixedGrowth
    assert.ok(bodyTokens > 1)
    body.output = "x ".repeat(bodyTokens - 1).trimEnd()
    assert.equal(readingGrowth(state), ordinarySummary + plannedDelta - 1,
        "confusable negative: one fewer body token is not the declared gross removal")
    body.output = "x ".repeat(bodyTokens).trimEnd()
    assert.equal(readingGrowth(state), ordinarySummary + plannedDelta,
        "the actual priced post-reading tail backs every token of the declared removal")
    stageOperation(state, {
        tool: "compress",
        outputAuthorityEvidence: { messagePreserveIds: [], externalBases: [] },
        anchorMessageId: "a2",
        expandedSummary: ADDITIVE_SUMMARY,
        consumedBlockIds: [],
        manageableToolIds: ["c2"],
        manageableMessageIds: ["a2"],
        preserveCallIds: [],
        newSummaryTokens: ordinarySummary,
        liveRemoved: ordinarySummary + plannedDelta,
        legacyTokens: { removed: legacySummary + plannedDelta, summary: legacySummary },
        plannedDelta,
        origins: new Map(),
    } as any)
}

/**
 * The premise `stagePostAnchorAdditiveCompress` establishes, re-checked against what the apply
 * ACTUALLY committed rather than against the helper's own inputs.
 *
 * Stated this way it is not circular: it reads the stored summary out of the applied state and
 * the declared placeholder off the record the apply produced, so it fails if the block ID moves,
 * if the header format changes, or if either counter stops agreeing with the one the helper used.
 */
function assertAdditiveCompressPremise(state: any): void {
    const stored = state.compressSummaries.at(-1)
    assert.equal(stored?.blockId, U4_FIRST_BLOCK_ID, "PREMISE: the expected block ID was allocated")
    assert.equal(
        countBody(activeOrdinaryCounter(state), stored.summary),
        countBody(activeOrdinaryCounter(state), addCompressedBlockHeader(U4_FIRST_BLOCK_ID, ADDITIVE_SUMMARY)),
        "PREMISE: the committed bytes are the ones the declared placeholder was computed from, " +
            "so the real-summary correction is zero and the deltas below are the queue's own",
    )
}

function runOverflowApply(state: any) {
    return applyQueueOnOverflowPreflight(
        state,
        makeConfig(),
        noopLogger,
        anchoredMessages(state),
        new Set<string>(),
    )
}

/** The explicit caller. `messageID: "a2"` resolves CB-3 to the `execute-management` part there. */
async function runExplicitApply(state: any): Promise<string> {
    const msgs = anchoredMessages(state)
    const client = {
        session: {
            messages: async () => ({ data: msgs }),
            prompt: async () => {},
        },
        tui: { showToast: async () => {} },
    }
    const tool = createExecuteTool({
        client,
        config: makeConfig(),
        workingDirectory: "",
        logger: noopLogger,
        getState: () => state,
    }) as any
    return tool.execute({}, { sessionID: "ses_ri", messageID: "a2" })
}

describe("CP-036 U-4 (C-16) — non-positive-delta applies, driven through the real callers", () => {
    // These still drive BOTH real callers. CP065 supersedes the old pre-only overflow figure:
    // both publish one prepared occupancy, D + priced tail - the nominal net removal. Preserve
    // the genuine pre/post partition, but do not infer a capacity verdict from its pre half alone.

    it("EXPLICIT: a zero-delta apply is observed as management yet completes nothing", () => {
        // The first half of §13.1's U-4 clause: `installStagedQueue` sets
        // `phaseHadManagementTool` on `ops.length > 0` alone, with no test of what the
        // operations achieved.
        const state = u4State()
        stagePreAnchorPrune(state, 0)

        return runExplicitApply(state).then(() => {
            assert.equal(state.phaseHadManagementTool, true, "observed as a qualifying apply")
            assert.equal(state.resetActive, true, "yet the reset does not complete on it")
            assert.equal(state.resetCount, 0)
            assert.equal(
                state.contextAwareness.managementPhaseActive,
                true,
                "the phase persists on PATH A's capacity authority, as an ordinary capacity phase would",
            )
        })
    })

    it("OVERFLOW: a zero-delta apply is observed as management yet completes nothing", () => {
        const state = u4State()
        stagePreAnchorPrune(state, 0)

        const applied = runOverflowApply(state)

        assert.ok(applied, "precondition: the projection was over trigger, so the queue applied")
        assert.equal(applied.totalDelta, 0)
        assert.equal(state.phaseHadManagementTool, true)
        assert.equal(state.resetActive, true)
        assert.equal(state.resetCount, 0)
        assert.equal(state.contextAwareness.managementPhaseActive, true)
        assert.equal(state.overflowQueueAppliedThisStep?.completedReset, false)
    })

    it("EXPLICIT: a NET-ADDITIVE apply raises the estimate and completes nothing", async () => {
        // The same qualified D and actual priced growth back the prepared count. A net addition
        // raises occupancy; neither clamp nor a pre-only subtraction may disguise it as recovery.
        const state = u4State()
        stagePreAnchorPrune(state, 8_000)
        stagePostAnchorAdditiveCompress(state, -9_000)
        const growth = readingGrowth(state)

        await runExplicitApply(state)

        assertAdditiveCompressPremise(state)
        assert.equal(state.phaseHadManagementTool, true)
        assert.equal(
            state.contextAwareness.lastTokenCount,
            U4_COUNT + growth + 1_000,
            "D + actual post-reading growth - (-1,000), with all additions retained",
        )
        assert.equal(state.resetActive, true, "capacity still binds, so nothing is earned")
        assert.equal(state.resetCount, 0)
        assert.equal(state.contextAwareness.managementPhaseActive, true)
    })

    it("OVERFLOW: the SAME net-additive queue keeps capacity binding, like explicit execute", () => {
        // The partition remains +8K pre / -9K post. CP065's one prepared occupancy replaces the
        // obsolete 192K pre-only figure; capacity, not the sign of either partition, decides.
        const state = u4State()
        stagePreAnchorPrune(state, 8_000)
        stagePostAnchorAdditiveCompress(state, -9_000)
        const growth = readingGrowth(state)

        const applied = runOverflowApply(state)

        assert.ok(applied)
        assertAdditiveCompressPremise(state)
        assert.equal(applied.totalDelta, -1_000, "net ADDITIVE overall")
        assert.equal(applied.preAnchorDelta, 8_000, "yet genuinely recovering pre-anchor capacity")
        assert.equal(
            state.contextAwareness.lastTokenCount,
            U4_COUNT + growth + 1_000,
            "the same qualified growth-inclusive occupancy as explicit execute",
        )
        assert.equal(state.resetActive, true, "the actual occupancy is still above the boundary")
        assert.equal(state.resetCount, 0)
        assert.equal(state.contextAwareness.managementPhaseActive, true)
    })

    it("OVERFLOW: a net-additive apply that does NOT cross the boundary still completes nothing", () => {
        // The other pre-removal amount also keeps capacity binding; its post debit is backed
        // by actual raw growth, so this is a coherent application rather than a guard fallback.
        const state = u4State()
        stagePreAnchorPrune(state, 1_000)
        stagePostAnchorAdditiveCompress(state, -2_000)
        const growth = readingGrowth(state)

        const applied = runOverflowApply(state)

        assert.ok(applied)
        assertAdditiveCompressPremise(state)
        assert.equal(applied.totalDelta, -1_000, "net additive, exactly as above")
        assert.equal(applied.preAnchorDelta, 1_000)
        assert.equal(applied.removalGuard?.withheldCredit, false)
        assert.equal(state.contextAwareness.lastTokenCount, U4_COUNT + growth + 1_000)
        assert.equal(state.phaseHadManagementTool, true)
        assert.equal(state.resetActive, true, "capacity still binds")
        assert.equal(state.resetCount, 0)
        assert.equal(state.overflowQueueAppliedThisStep?.completedReset, false)
    })

    it("CONTROL: on BOTH paths a genuinely positive apply that crosses the boundary completes", async () => {
        // Proves every negative above reports a refusal rather than a fixture that never
        // applied, never reached the completion test, or never had a reset to complete.
        const explicit = u4State()
        const growth = readingGrowth(explicit)
        assert.ok(U4_COUNT + growth - 8_000 < mgmtThreshold())
        stagePreAnchorPrune(explicit, 8_000)
        await runExplicitApply(explicit)
        assert.equal(explicit.contextAwareness.lastTokenCount, U4_COUNT + growth - 8_000)
        assert.equal(explicit.resetActive, false, "explicit: the growth-inclusive occupancy crosses the boundary")
        assert.equal(explicit.resetCount, 1)

        const overflow = u4State()
        stagePreAnchorPrune(overflow, 8_000)
        const applied = runOverflowApply(overflow)
        assert.ok(applied)
        assert.equal(overflow.contextAwareness.lastTokenCount, U4_COUNT + growth - 8_000)
        assert.equal(overflow.resetActive, false, "overflow: same figure, same verdict")
        assert.equal(overflow.resetCount, 1)
    })

    it("CONTROL: the two paths agree whenever the queue is wholly pre-anchor", () => {
        // Keep the degenerate partition control alongside the mixed-sign occupancy control.
        // With no post-anchor operation, `totalDelta === preAnchorDelta` still holds.
        const state = u4State()
        stagePreAnchorPrune(state, 8_000)
        const applied = runOverflowApply(state)
        assert.ok(applied)
        assert.equal(applied.totalDelta, applied.preAnchorDelta, "the partition is degenerate here")
        assert.equal(applied.postAnchorDelta, 0)
    })
})

/**
 * F-1's LINKAGE — the step between the two describes above, now runtime-verified.
 *
 * Both ends of F-1's chain were already real: the preflight genuinely closes the phase (first
 * describe, real caller), and a closed phase genuinely yields a non-licensing directive (second
 * describe, real builder). What no fixture proved was the middle — that `applyOverflowProtection`
 * LEAVES the phase closed on the queue-relieved path rather than re-opening it via
 * `enterOverflowPhase`. It rested on the design audit's source trace.
 *
 * WHY IT WAS BLOCKED, AND WHY THE RECORDED REASON WAS WRONG. The blocker was recorded as needing
 * "an ARMED post-management baseline whose anchor sits after a real removable tool output",
 * after a probe measured `preAnchorDelta = 0` on a queue with `totalDelta = 400`. That premise
 * is false: the pre/post-anchor split is computed by `isPreAnchorOperation` against
 * `findLastTokenizedAssistantIndex(messages)`, which reads the MESSAGES ALONE and never consults
 * the baseline. The real cause was fixture shape — the probe's prune targeted a call ID that no
 * message carried, and an op whose targets resolve to no index is classified post-anchor. See
 * `anchoredMessages()` above, which fixes both that and the CB-4 part-`id` trap.
 *
 * What the fixture genuinely needs is only the threshold geometry: the preflight auto-applies
 * ONLY while `projected > triggerThreshold` (`hooks.ts:296`), and the under-trigger branch that
 * records an event WITHOUT re-opening a phase (`overflow-protection.ts:470-498`) requires the
 * RE-projection to have fallen under that same threshold — so the apply must carry the
 * projection below `boundary - safetyMargin`.
 */
describe("CP-036 F-1 linkage — the phase STAYS closed across the rest of the transform", () => {
    // Production call order, verified in source: `applyQueueOnOverflowPreflight` (`hooks.ts:1704`)
    // → `applyOverflowProtection` (`:1751`) → `insertManagementContext` (`:1758`).
    //
    // Reachable geometry (D-01): from 200,000, both prunes COMPLETE the reset — 170,000 and
    // 194,000 are each below the 196,200 management threshold — but only the larger carries the
    // re-projection below the 190,000 trigger. That is what isolates the linkage: completion is
    // held constant and only the projection side varies.
    const RELIEVED_COUNT = U4_COUNT // 200,000 — above trigger, above management threshold
    const PRUNE = 30_000 // ⇒ 170,000, comfortably under the 190,000 trigger
    const INSUFFICIENT_PRUNE = 6_000 // ⇒ 194,000: completes, yet still OVER the trigger

    function relievedState(): any {
        const state = u4State()
        state.contextAwareness.lastTokenCount = RELIEVED_COUNT
        stagePreAnchorPrune(state, PRUNE)
        return state
    }

    it("the re-projection falls under the trigger and NOTHING re-opens the phase", () => {
        const state = relievedState()
        const messages = anchoredMessages(state)

        const applied = applyQueueOnOverflowPreflight(
            state,
            makeConfig(),
            noopLogger,
            messages,
            new Set<string>(),
        )
        assert.ok(applied, "step 1: the queue applied")
        assert.equal(applied.preAnchorDelta, PRUNE, "and it was genuinely pre-anchor relief")
        assert.equal(state.contextAwareness.managementPhaseActive, false, "step 1 closed the phase")

        // Step 2 — the previously unproven middle. The message array is deliberately NOT
        // re-rendered through `applyManagement` first, which makes this projection an
        // OVER-estimate of production's; the assertion is therefore conservative.
        const result = applyOverflowProtection(
            state,
            noopLogger,
            makeConfig(),
            messages,
            new Set<string>(),
        )

        assert.equal(result.triggered, false, "the re-projection is under the trigger")
        assert.ok(
            result.projectedBefore <= result.triggerThreshold,
            `projection ${result.projectedBefore} must sit under trigger ${result.triggerThreshold}`,
        )
        assert.equal(
            state.contextAwareness.managementPhaseActive,
            false,
            "F-1's linkage: the queue-relieved path records an event and does NOT re-open the phase",
        )
        assert.equal(state.overflowEventThisStep, true, "the event is still disclosed")
    })

    it("so the directive the agent actually receives makes no licensure claim", () => {
        // The whole chain end to end, at the surface the agent reads.
        const state = relievedState()
        const messages = anchoredMessages(state)

        applyQueueOnOverflowPreflight(state, makeConfig(), noopLogger, messages, new Set<string>())
        applyOverflowProtection(state, noopLogger, makeConfig(), messages, new Set<string>())
        const text = buildOverflowDirectiveText(state, makeConfig())

        assert.ok(!text.includes(LICENSED), "no call is invited against a closed phase")
        assert.ok(text.includes(CLOSED), "and the completion is disclosed instead")
    })

    it("CONTROL: a reduction too small to cross the trigger DOES re-open the phase", () => {
        // The discriminating half. Without it, "the phase stayed closed" could be a property of
        // this fixture rather than of falling under the trigger — and it is precisely the
        // re-opening branch that made the earlier, mis-shaped probe unable to see the linkage.
        const state = u4State()
        state.contextAwareness.lastTokenCount = RELIEVED_COUNT
        stagePreAnchorPrune(state, INSUFFICIENT_PRUNE) // ⇒ 194,000 — still over the trigger
        const messages = anchoredMessages(state)

        applyQueueOnOverflowPreflight(state, makeConfig(), noopLogger, messages, new Set<string>())
        assert.equal(state.contextAwareness.managementPhaseActive, false, "step 1 still closed it")

        const result = applyOverflowProtection(
            state,
            noopLogger,
            makeConfig(),
            messages,
            new Set<string>(),
        )

        assert.equal(result.triggered, true, "still over the trigger, so withholding runs")
        assert.equal(
            state.contextAwareness.managementPhaseActive,
            true,
            "and THAT path re-opens the phase — which is why the geometry above is load-bearing",
        )
    })
})

// ================================================================
// C-03 / C-05 — completion site (a) on the EXPLICIT path, at the real boundary
// ================================================================

describe("CP-036 §6.3 (C-03) — explicit completion, driven through `createExecuteTool`", () => {
    // The §13.5 fidelity audit recorded C-03 as PARTIAL: the boundary was tested only through
    // the pure percentage helper, so nothing proved `createExecuteTool` reaches that helper with
    // the right capture, the right `opCount`, or the right pre-apply count — nor that completion
    // is pinned after every generic assignment (§6.6) rather than before them.
    //
    // The triple is genuinely adjacent. Derived usable capacity of 218,000 at a 90% threshold
    // puts the boundary at exactly 196,200. Price the post-reading tail, then remove G plus
    // 3,799 / 3,800 / 3,801: D + G - (G + delta) lands at 196,201 / 196,200 / 196,199.
    // These remain one token either side and exactly ON the strict `<` boundary.

    const runWithDelta = async (delta: number) => {
        const state = u4State()
        stagePreAnchorPrune(state, delta + readingGrowth(state))
        const result = await runExplicitApply(state)
        assert.equal(state.contextAwareness.lastTokenCount, U4_COUNT - delta)
        return { state, result }
    }

    it("BELOW the threshold (estimate 196,199): the reset completes", async () => {
        const { state, result } = await runWithDelta(3_801)

        assert.equal(state.resetActive, false)
        assert.equal(state.resetCount, 1)
        assert.equal(state.contextAwareness.managementPhaseActive, false, "the phase closed")
        assert.match(result, /reset/i, "and the agent is told, in the tool result it reads")
    })

    it("EXACTLY AT the threshold (estimate 196,200): it does NOT complete", async () => {
        // The rule is `postApplyPct < threshold`, so landing ON the boundary leaves capacity
        // binding. One token of movement separates this from the case above.
        const { state } = await runWithDelta(3_800)

        assert.equal(state.resetActive, true)
        assert.equal(state.resetCount, 0)
        assert.equal(state.contextAwareness.managementPhaseActive, true)
    })

    it("ABOVE the threshold (estimate 196,201): it does NOT complete", async () => {
        const { state } = await runWithDelta(3_799)

        assert.equal(state.resetActive, true)
        assert.equal(state.resetCount, 0)
        assert.equal(state.contextAwareness.managementPhaseActive, true)
    })

    it("CONTROL: all three genuinely APPLIED — the two refusals are not failed applies", async () => {
        // Without this, "did not complete" would be satisfied by a queue that never applied, a
        // tool that threw, or a `resetActive` that was never set.
        //
        // The witness must be one COMPLETION DOES NOT ERASE. `phaseHadManagementTool` is not:
        // §6.6 pins it to `false` on a completed reset, so the completing case legitimately
        // reads false and an earlier draft of this control failed here. Fixing it meant fixing
        // the control, never the assertion — and the same fact is why the §6.6 tuple test needs
        // this control at all, since its own `phaseHadManagementTool === false` would otherwise
        // pass just as well on an apply that never ran.
        for (const delta of [3_799, 3_800, 3_801]) {
            const { state } = await runWithDelta(delta)
            assert.equal(state.stagedOps.length, 0, `delta ${delta}: the queue applied`)
            assert.equal(state.outputAuthority.outputs.revisions.c1.revisions.at(-1).representation.kind, "prune", `delta ${delta}: the prune landed`)
            assert.equal(state.stats.totalManageTokens > 0, true, `delta ${delta}: tokens folded`)
        }
    })

    it("CONTROL: the non-completing applies DO carry the management flag", async () => {
        // The other side of that asymmetry, pinned so it reads as designed behaviour rather
        // than as an accident of which fields completion happens to clear.
        for (const delta of [3_799, 3_800]) {
            const { state } = await runWithDelta(delta)
            assert.equal(state.phaseHadManagementTool, true, `delta ${delta}`)
        }
    })

    it("§6.6: the completed tuple is pinned AFTER every generic assignment", async () => {
        // C-05's explicit half. §14.1 makes "final tuple differs from §6.6 or is later
        // overwritten" a merge blocker, and the ordering is the substance: the generic
        // assignments in `install` (success flags, timestamp, baseline arming) all run before
        // `completeAppliedReset`, so asserting the tuple on the REAL caller is what proves none
        // of them wins.
        const { state } = await runWithDelta(3_801)

        assert.equal(state.lastManagementSucceeded, true)
        assert.ok(state.contextAwareness.lastManagementTimestamp > 0)
        assert.equal(state.phaseHadManagementTool, false)
        assert.equal(state.executeCompletedPendingExit, false)
        assert.equal(state.turnBoundaryExit, false)
        assert.equal(state.turnBoundaryGeneration, null)
        assert.equal(state.turnBoundaryVoluntary, false)
        assert.equal(state.turnHasUnresolvedManagementRetry, false)
        assert.equal(state.managementActivityGeneration, 0)
        assert.equal(state.resetActive, false)
        assert.equal(state.allPromoted, false)
    })

    it("§6.3: `executeCompletedPendingExit` is set on a NON-completing apply, and only then", async () => {
        // The discriminating control for the tuple member above. `exitManagementPhase` would
        // clear the flag a moment later anyway, so asserting `false` after completion proves
        // nothing on its own — the contract is that the gate refuses to SET it, which only shows
        // against a case where the same code path does set it.
        const { state } = await runWithDelta(3_800)

        assert.equal(state.resetActive, true, "precondition: this apply did not complete")
        assert.equal(state.executeCompletedPendingExit, true)
    })

    it("§4.2: a reset's own apply never establishes capacity evidence", async () => {
        // R-15's converse at the real caller: reset work cannot manufacture the prerequisite for
        // the NEXT reset. Settlement additionally clears it, so both the refusal and the clear
        // are covered by the completing and non-completing cases together.
        const completing = await runWithDelta(3_801)
        assert.equal(completing.state.capacityManagementOccurred, false)

        const persisting = await runWithDelta(3_800)
        assert.equal(persisting.state.capacityManagementOccurred, false)
    })
})

// ================================================================
// C-09 / C-10 / C-11 — the baseline/validation/carry triple across two applies
// ================================================================

describe("CP-036 §5.1 item 4 (C-09/10/11) — supersede the baseline, carry the reasoning through", () => {
    /**
     * DD-18 preserves the held pre-reset baseline, its validation flag and the paired
     * `overflowReasoningCarry` through reset ENTRY. At the first successful apply the three
     * diverge: the baseline and its flag are SUPERSEDED by fresh arming, while the carry is
     * carried through UNTOUCHED.
     *
     * The asymmetry is load-bearing and one-directional. `armPostManagementBaseline` reads the
     * LIVE carry into the new baseline (`post-management-baseline.ts:145`), and the carry is the
     * sole provenance for R_prev (`state.ts:357`) while the overflow projection base is
     * `lastTokenCount + overflowReasoningCarry`. Zeroing it before arming would UNDER-project the
     * next request — the one error direction the transport floor cannot absorb. Supersession
     * never nulls the baseline, so ICM's "every baseline-null path clears the paired carry"
     * invariant is untouched.
     *
     * The §13.5 audit recorded all three as absent ("code trace only"), on both paths.
     */
    const CARRY = 4_321

    function heldTriple(): any {
        const state = u4State()
        state.contextAwareness.postManagementBaseline = {
            active: true,
            baselineCount: U4_COUNT,
            baselineUsagePct: 28,
            anchorMessageId: "a1",
            anchorCreatedAt: 200,
            overflowReasoningCarry: CARRY,
        }
        const baseline = state.contextAwareness.postManagementBaseline
        const tail = estimatePostAnchorGrowth(state, anchoredMessages(state), baseline,
            new Set(), activeOrdinaryCounter(state))
        baseline.baselineCount = U4_COUNT - tail
        baseline.baselineUsagePct = Math.round(baseline.baselineCount / MODEL_LIMIT.limit.context * 100)
        assert.equal(baseline.baselineCount + tail, state.contextAwareness.lastTokenCount,
            "the offset and the SAME HOLD tail reconstruct the declared occupancy")
        state.contextAwareness.lastTokenCountProvenance = "derived"
        state.postManagementBaselineNeedsValidation = true
        state.contextAwareness.overflowReasoningCarry = CARRY
        return state
    }

    /**
     * Deltas chosen so NEITHER apply completes: from 200,000 the boundary is 196,200, and
     * 1,000 per apply lands 199,000 then 198,000 — both still above it, so capacity keeps
     * binding. Two applies therefore run on one live reset, which is what C-10 needs.
     */
    const STEP = 1_000

    it("EXPLICIT: the first apply supersedes the baseline and clears the flag, keeping the carry", async () => {
        const state = heldTriple()
        const heldCount = state.contextAwareness.postManagementBaseline.baselineCount
        stagePreAnchorPrune(state, STEP)

        await runExplicitApply(state)

        assert.equal(state.resetActive, true, "precondition: this apply did not complete the reset")
        assert.notEqual(
            state.contextAwareness.postManagementBaseline?.baselineCount,
            heldCount,
            "the held pre-reset baseline is SUPERSEDED, not retained",
        )
        assert.notEqual(state.contextAwareness.postManagementBaseline, null, "and never NULLED")
        assert.equal(state.postManagementBaselineNeedsValidation, false, "its validation flag goes with it")
        assert.equal(state.contextAwareness.overflowReasoningCarry, CARRY, "the carry is untouched")
    })

    it("OVERFLOW: the first apply does the same, on the path that never armed before", () => {
        // This path previously took the `setContextCount` branch and never armed a baseline at
        // all, so without CP-036's supersession the stale pre-reset `baselineCount` would keep
        // being reported after reset work landed — the exact stale-high count DD-18 exists to
        // avoid, reintroduced by this CP's own preservation rule.
        const state = heldTriple()
        const heldCount = state.contextAwareness.postManagementBaseline.baselineCount
        stagePreAnchorPrune(state, STEP)

        const applied = runOverflowApply(state)

        assert.ok(applied)
        assert.equal(state.resetActive, true, "precondition: no completion")
        assert.notEqual(state.contextAwareness.postManagementBaseline?.baselineCount, heldCount)
        assert.notEqual(state.contextAwareness.postManagementBaseline, null)
        assert.equal(state.postManagementBaselineNeedsValidation, false)
        assert.equal(state.contextAwareness.overflowReasoningCarry, CARRY)
    })

    it("EXPLICIT: a SECOND apply's fresh baseline captures the live non-zero carry", async () => {
        // C-10 proper. The second arming must read the carry from LIVE state, so a repeat
        // management before RELEASE cannot drop reasoning out of the projection base.
        const state = heldTriple()
        stagePreAnchorPrune(state, STEP)
        await runExplicitApply(state)

        stageOperation(state, {
            tool: "prune",
            callIDs: ["c3"],
            plannedDelta: STEP,
            origins: new Map(),
        } as any)
        await runExplicitApply(state)

        assert.equal(state.resetActive, true, "two applies on ONE live reset")
        assert.equal(
            state.contextAwareness.postManagementBaseline?.overflowReasoningCarry,
            CARRY,
            "the fresh baseline carries R_prev forward (post-management-baseline.ts:145)",
        )
        assert.equal(state.contextAwareness.overflowReasoningCarry, CARRY, "and live still holds it")
    })

    it("OVERFLOW: a SECOND apply's fresh baseline captures the live non-zero carry", () => {
        const state = heldTriple()
        stagePreAnchorPrune(state, STEP)
        runOverflowApply(state)

        stageOperation(state, {
            tool: "prune",
            callIDs: ["c3"],
            plannedDelta: STEP,
            origins: new Map(),
        } as any)
        const second = runOverflowApply(state)

        assert.ok(second, "the second overflow apply ran")
        assert.equal(state.resetActive, true)
        assert.equal(
            state.contextAwareness.postManagementBaseline?.overflowReasoningCarry,
            CARRY,
        )
        assert.equal(state.contextAwareness.overflowReasoningCarry, CARRY)
    })

    it("C-11: no reset apply path zeroes the carry — including one that COMPLETES", async () => {
        // Completion is a reset path too, and it is the one most likely to zero things: it runs
        // `settleAppliedReset` and `exitManagementPhase` over the whole phase. §13.1's rule is
        // unqualified — no reset path sets the carry to `0`.
        const explicit = heldTriple()
        stagePreAnchorPrune(explicit, 8_000) // crosses the boundary ⇒ completes
        await runExplicitApply(explicit)
        assert.equal(explicit.resetActive, false, "precondition: this one completed")
        assert.equal(explicit.contextAwareness.overflowReasoningCarry, CARRY)

        const overflow = heldTriple()
        stagePreAnchorPrune(overflow, 8_000)
        runOverflowApply(overflow)
        assert.equal(overflow.resetActive, false, "precondition: this one completed too")
        assert.equal(overflow.contextAwareness.overflowReasoningCarry, CARRY)
    })

    it("CONTROL: the arming really READS live state — a changed carry is picked up", () => {
        // Without this, every assertion above would pass on an arming that merely copied the
        // held baseline's own `overflowReasoningCarry` field forward, or on one that never
        // re-armed at all. Moving the LIVE carry between the two applies discriminates: only a
        // live read can observe the new value.
        const state = heldTriple()
        stagePreAnchorPrune(state, STEP)
        runOverflowApply(state)
        assert.equal(state.contextAwareness.postManagementBaseline?.overflowReasoningCarry, CARRY)

        state.contextAwareness.overflowReasoningCarry = CARRY + 999
        stageOperation(state, {
            tool: "prune",
            callIDs: ["c3"],
            plannedDelta: STEP,
            origins: new Map(),
        } as any)
        runOverflowApply(state)

        assert.equal(
            state.contextAwareness.postManagementBaseline?.overflowReasoningCarry,
            CARRY + 999,
            "the second arming read the LIVE carry, not the previous baseline's copy",
        )
    })

    it("CONTROL: a zero carry stays zero — the assertions track the value, not a non-null check", () => {
        // The negative pole. A test suite that only ever sees a non-zero carry cannot tell
        // "carried through" from "assigned some truthy default".
        const state = u4State()
        state.contextAwareness.overflowReasoningCarry = 0
        stagePreAnchorPrune(state, STEP)

        runOverflowApply(state)

        assert.equal(state.contextAwareness.postManagementBaseline?.overflowReasoningCarry, 0)
        assert.equal(state.contextAwareness.overflowReasoningCarry, 0)
    })
})


// ================================================================
// T-05 — host order: no stale reset prompt on the completing request
// ================================================================

describe("CP-036 §10.3 (T-05) / CP-ctx-065 §6 — reset's method is never system-prompt text", () => {
    /**
     * T-05 guarded a stale `reset.md` in the system prompt: the host runs the MESSAGES transform
     * before the SYSTEM transform, so an overflow apply that completes a reset in the first half
     * must not leave the second half teaching the protocol for a phase that has closed.
     *
     * CP-ctx-065 §6 removes the hazard at its root: reset adds nothing to the system prompt, in
     * any mode, active or not (the user: reset "was never supposed to add text to the system
     * prompt"). Its method rides the result of the `icm-cmd reset` call that starts it, appended
     * by ICM's `tool.execute.after` handler - which declines once the episode has ended. The
     * cases keep T-05's three states and replace "rendered while active" with "carried by the
     * call while active", so each absence below still has a control proving the method exists
     * and is delivered where it now belongs.
     */
    const RESET_PROMPT_MARKER = "## In-Session Reset"
    const MODE_TEXT: Record<string, string> = {
        optimize: "This mode uses periodic **assessment** checkpoints.",
        cyclic: "Context management operates in cycles, not continuously.",
        // mode-compact.md also carries optimize's checkpoint sentence; this heading is its own.
        compact: "## Structured Context Renewal",
    }

    const observedModel = (): any => ({
        modelID: "test-model",
        limit: { context: 250_000, output: 32_000 },
    })

    async function systemPromptFor(state: any, mode = "optimize"): Promise<string> {
        const config = makeConfig()
        config.contextAwareness.mode = mode
        // Compact needs stored delivery; under request-only delivery it resolves to optimize.
        if (mode === "compact") state.requestContext = { requestOnly: "refuse" }
        const sessions = new Map<string, any>([["ses_ri", state]])
        const handler = createSystemPromptHandler(sessions, noopLogger, config)
        const output = { system: ["base system"] }
        await handler({ sessionID: "ses_ri", model: observedModel() }, output)
        return output.system.join("\n")
    }

    /** The reset call as the after-hook sees it: the CLI prints the handler's message. */
    function resetCallResult(state: any): { appended: boolean; output: string } {
        state.resetCarrier = {
            invoker: { kind: "tool-call", messageId: "a-reset", partId: "p-reset", callId: "c-reset" },
            appended: false,
            presentationPending: true,
            retargetedPhase: null,
        }
        const output = { title: "icm-cmd reset", output: "In-session reset initiated.\n", metadata: {} }
        const appended = appendResetMethod(
            state,
            { tool: "bash", sessionID: "ses_ri", callID: "c-reset" },
            output,
            noopLogger,
        )
        return { appended, output: output.output }
    }

    it("the system prompt carries no reset protocol once the same request's apply completed the reset", async () => {
        const state = u4State()
        stagePreAnchorPrune(state, 8_000) // crosses the boundary ⇒ completes

        // First half of the request: the messages transform.
        const applied = applyQueueOnOverflowPreflight(
            state, makeConfig(), noopLogger, anchoredMessages(state), new Set<string>(),
        )
        assert.ok(applied, "precondition: the queue applied")
        assert.equal(state.resetActive, false, "precondition: and the reset completed")

        // Second half of the SAME request: the system transform.
        const system = await systemPromptFor(state)

        assert.ok(
            !system.includes(RESET_PROMPT_MARKER),
            "no reset protocol may be taught for a phase that closed earlier in this request",
        )
        // ...and the carrier declines too: a call returning after its episode ended gets nothing.
        const result = resetCallResult(state)
        assert.equal(result.appended, false)
        assert.equal(result.output, "In-session reset initiated.\n", "the call's own output only")
    })

    it("while the reset is ACTIVE the system prompt still carries none, in optimize, cyclic and compact; the reset call's result carries the method", async () => {
        // The former CONTROL rendered `reset.md` here. Its job - proving the absence above is not
        // a handler that cannot produce the method - now falls to the carrier, and each mode's own
        // text proves the handler rendered that mode rather than returning early.
        for (const mode of ["optimize", "cyclic", "compact"]) {
            const state = u4State()
            assert.equal(state.resetActive, true, "precondition: an active reset")

            const system = await systemPromptFor(state, mode)

            assert.equal(state.resolvedMode, mode, `${mode}: precondition: that mode resolved`)
            assert.ok(system.includes(MODE_TEXT[mode]), `${mode}: the mode's prompt rendered`)
            assert.ok(!system.includes(RESET_PROMPT_MARKER), `${mode}: no reset text in the system prompt`)

            const result = resetCallResult(state)
            assert.equal(result.appended, true, `${mode}: the carrier appended`)
            assert.equal(
                result.output,
                `In-session reset initiated.\n\n${renderResetMethodBlock()}`,
                `${mode}: the call's output, a blank line, then the method block, exactly once`,
            )
            assert.ok(result.output.includes(RESET_PROMPT_MARKER))
        }
    })

    it("a NON-completing apply leaves the reset active, and still no system-prompt text", async () => {
        // The discriminating middle of the original trio: completion is what ends the episode
        // (and with it the carrier's willingness to append), not "an overflow apply happened".
        const state = u4State()
        stagePreAnchorPrune(state, 1_000) // stays at/above the boundary ⇒ no completion

        const applied = applyQueueOnOverflowPreflight(
            state, makeConfig(), noopLogger, anchoredMessages(state), new Set<string>(),
        )
        assert.ok(applied)
        assert.equal(state.resetActive, true, "precondition: the reset persists")

        const system = await systemPromptFor(state)

        assert.ok(!system.includes(RESET_PROMPT_MARKER), "the system prompt is not reset's carrier")
        assert.equal(resetCallResult(state).appended, true, "the episode is live, so the carrier would append")
    })

    it("CONTROL: the handler rendered ICM's prompt at all, so absence is not silence", async () => {
        // Named check #2. Every assertion above reads a string out of `output.system`; if the
        // handler had returned early — internal-agent signature, missing sessionID, no stage
        // tool — the negative would pass vacuously.
        const state = u4State()
        stagePreAnchorPrune(state, 8_000)
        applyQueueOnOverflowPreflight(
            state,
            makeConfig(),
            noopLogger,
            anchoredMessages(state),
            new Set<string>(),
        )

        const system = await systemPromptFor(state)

        assert.ok(system.length > "base system".length, "ICM appended its own system prompt")
        assert.ok(system.includes("base system"), "on top of the host's, not replacing it")
    })
})

// ================================================================
// T-01 remainder — every static E.13 message, byte-exact
// ================================================================

describe("CP-036 §7.3 — the E.13 rejection messages are byte-exact", () => {
    // §14.1 makes any §7 string that is not byte-exact a merge blocker, and the fidelity audit
    // found E.13's variants unpinned. Asserted against SOURCE rather than through the handler
    // so every branch is covered without constructing eight rejection states.
    const RESET_TS = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "..",
        "lib",
        "commands",
        "reset.ts",
    )
    const source = () => readFileSync(RESET_TS, "utf8")

    // One per ineligibility code. `queue-not-empty` is absent by design: it is built
    // dynamically because it carries the op count and, when the plan is valid, the delta.
    const E13 = [
        "In-session reset is disabled in the current configuration.",
        "icm-cmd reset unavailable: context awareness is disabled, so reset's phase machinery is unavailable.",
        "icm-cmd reset unavailable: ICM has not activated in this session. Reset does not self-activate.",
        "icm-cmd reset unavailable: no capacity-conditioned management has applied yet in this session.",
        "icm-cmd reset unavailable: reset already active.",
        "icm-cmd reset unavailable: a phase transition is pending. Let it close before retrying.",
        "icm-cmd reset unavailable: no management tool plus execute-management path is usable under the effective config and permissions.",
    ]

    it("every static E.13 message renders byte-exact", () => {
        const text = source()
        const missing = E13.filter((m) => !text.includes(m))
        assert.deepEqual(missing, [], "E.13 messages must match the §7.3 contract exactly")
    })

    it("CONTROL: a near-miss is rejected, so the check is not matching loosely", () => {
        // Same instrument, a string confusable with a real one. Without this, a substring-happy
        // assertion could pass on prose that merely resembles the contract.
        assert.ok(
            !source().includes("icm-cmd reset unavailable: reset already active"  + " now."),
            "the instrument must discriminate, not merely find similar text",
        )
    })

    it("§7.6 — no E.13 message claims a plateau or promises SAMS retrieval", () => {
        const text = source()
        for (const m of E13) {
            assert.ok(!m.includes("plateau"), `${m} must not attribute a plateau`)
            assert.ok(!m.includes("SAMS"), `${m} must not promise retrieval`)
        }
        assert.ok(text.length > 0, "control: the source was actually read")
    })
})

// ================================================================
// T-03 — §7.6 forbidden-claim sweep, as a STANDING test
// ================================================================

describe("CP-036 Appendix H — the SPEC reproduces the shipped reset prompt", () => {
    // STANDING protection for a property that had been verified three times by scratch script
    // and never once by a committed test. A scratch instrument is not a guard, and this one
    // failed in exactly the way an unguarded instrument does: the most recent resync silently
    // spliced a trailing-empty artifact INSIDE the fence, and its own check reported success
    // because it was TAUTOLOGICAL — it compared the spliced body against the very array it had
    // spliced from. The controls below make that class of failure impossible to reintroduce
    // unnoticed, rather than re-earned by hand at each resync.

    const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

    /** The SPEC sits beside the ICM repo; for a linked worktree the root is behind a `.git` FILE. */
    const specPath = (): string | null => {
        let main = REPO
        try {
            const dotGit = path.join(REPO, ".git")
            if (statSync(dotGit).isFile()) {
                const m = readFileSync(dotGit, "utf8").match(/gitdir:\s*(.+)/)
                if (m) main = path.resolve(m[1].trim(), "..", "..", "..")
            }
        } catch {
            /* not a git checkout — the reachability assertion below reports it */
        }
        const p = path.resolve(main, "..", "Artifacts_Agents", "SPEC-icm-v2-mode-optimize.md")
        try {
            return statSync(p).isFile() ? p : null
        } catch {
            return null
        }
    }

    /**
     * The shipped prompt, with the trailing-newline artifact stripped. `split(/\r?\n/)` yields a
     * final empty element for a newline-terminated file, and splicing that in is what put a
     * blank line inside the fence.
     */
    const shipped = (): string[] => {
        const lines = readFileSync(path.join(REPO, "lib", "prompts", "reset.md"), "utf8").split(
            /\r?\n/,
        )
        assert.match(lines[0], CP073_PROVENANCE, "only the latest source provenance is non-payload")
        lines.shift()
        assert.equal(lines.join("\n"), RESET, "whole source payload equals the generated method")
        while (lines.length && lines[lines.length - 1] === "") lines.pop()
        return lines
    }

    /** Both sides re-read FROM DISK every call — never compared against an in-memory ancestor. */
    const located = () => {
        const p = specPath()
        assert.ok(p, "Appendix H's SPEC must be reachable for this guard to mean anything")
        const spec = readFileSync(p as string, "utf8").split(/\r?\n/)
        const body = shipped()
        const open = spec.findIndex((l, i) => l === "```markdown" && spec[i + 1] === body[0])
        assert.ok(open >= 0, "Appendix H's fenced block must be locatable")
        return { spec, body, open }
    }

    it("is content-identical to the reset.md payload after newline normalization", () => {
        const { spec, body, open } = located()
        assert.deepEqual(spec.slice(open + 1, open + 1 + body.length), body)
    })

    it("closes immediately after the body — no stray line inside the fence", () => {
        const { spec, body, open } = located()
        assert.equal(spec[open + 1 + body.length], "```")
    })

    it("CONTROL: a one-character mutation is detected", () => {
        // Without this, "identical" could hold because the comparison cannot fail.
        const { spec, body, open } = located()
        assert.notDeepEqual(
            spec.slice(open + 1, open + 1 + body.length),
            body.map((l, i) => (i === 0 ? l + "X" : l)),
        )
    })

    it("CONTROL: an extra blank line inside the fence is detected", () => {
        // The EXACT artifact a prior resync introduced, pinned by name so the regression has a
        // dedicated witness rather than relying on the fence-position check alone.
        const { spec, body, open } = located()
        assert.notDeepEqual(spec.slice(open + 1, open + 2 + body.length), [...body, ""])
    })
})

describe("CP-036 §7.6 — no forbidden claim survives anywhere in lib/", () => {
    // CP-036 Rev 3.5 (change 16) now requires this as a standing test rather than a one-time
    // grep. A grep establishes only that the corpus was clean at one moment; it cannot prevent
    // reintroduction, and §14.1 makes a forbidden claim merge-blocking.
    const LIB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "lib")

    const walk = (dir: string): string[] => {
        const out: string[] = []
        for (const entry of readdirSync(dir)) {
            const p = path.join(dir, entry)
            if (statSync(p).isDirectory()) out.push(...walk(p))
            // `.generated.ts` INCLUDED on purpose: the generated prompt is where a stale claim
            // actually reaches the agent.
            else if (p.endsWith(".ts") || p.endsWith(".md")) out.push(p)
        }
        return out
    }

    // §7.6's claim list. `optimization-plateau` is deliberately NOT swept as a bare term:
    // §7.6 forbids claiming that evidence or E.12 PROVES a plateau, not the concept's
    // existence, and `system.md` uses it as ICM's general optimization concept. It is scoped
    // to the reset surfaces below instead — a blanket sweep would damage the system prompt.
    const FORBIDDEN = [
        "all content eligible",
        "all context eligible",
        "bypasses all protection",
        "indexed in SAMS",
        "remains indexed",
        "SAMS for retrieval",
        "SAMS indexes",
        "20-40%",
        "empty summary",
        "majority of context",
        "multiple optimization cycles",
        // §7.6 forbids claiming MANAGEABILITY of reset/U1/U2/system instructions. Swept as a
        // broad phrase on purpose: legitimate uses (ordinary CONTENT becoming manageable) are
        // exempted individually at their site, which is what keeps the rule honest.
        "becomes manageable",
        "hard floor suspended",
    ]

    // ================================================================
    // Exemption shape: PER-CLAIM in-source markers
    // ================================================================
    //
    // A marker names the ONE claim it exempts: `icm-sweep-allow: <claim>`. A bare marker
    // exempts nothing.
    //
    // This closes the last of three successively narrower blind spots. The allowance was first
    // whole-FILE (any claim in a listed file passed), then `(file, claim)` PAIRS (any number of
    // occurrences of that claim passed), then a bare line marker — which still licensed a
    // DIFFERENT claim appended to a marked line. Each shape looked airtight until a mutation
    // found the gap, which is the argument for naming the claim rather than fencing a region:
    // there is nothing left for the exemption to over-cover.
    //
    // SCOPE — `lib/` only, deliberately. Design-document coverage was tried and withdrawn (see
    // CP §7.6.1): this matches a fixed list of ALREADY-ASSESSED strings and cannot assess
    // truth, so it guards against regression of known phrasings, not against false claims in
    // general. For a one-time corpus sweep, grep and `file_search` already do the job and need
    // no exception encoding at all — the encoding exists only because the check is standing.
    const MARKER = "icm-sweep-allow"

    /**
     * The claims a line's marker actually names. The payload runs from the marker to the end of
     * the comment, so a claim quoted BEFORE the marker (the usual case — the marker annotates a
     * line that quotes a retired claim) cannot accidentally satisfy it.
     */
    const markedClaims = (line: string): string[] => {
        const at = line.indexOf(MARKER)
        if (at < 0) return []
        const rest = line.slice(at + MARKER.length)
        const end = rest.indexOf("-->")
        const payload = end >= 0 ? rest.slice(0, end) : rest
        return FORBIDDEN.filter((c) => payload.includes(c))
    }

    const rel = (p: string) => path.relative(LIB, p).split(path.sep).join("/")

    /**
     * Line-scoped, claim-scoped. `overrides` lets a test push mutated content through the SAME
     * rule without touching disk — which is how the regressions below prove discrimination.
     */
    const sweep = (overrides: Record<string, string> = {}) => {
        const violations: string[] = []
        const allowed: string[] = []
        const marked: string[] = []
        const files = walk(LIB)
        for (const file of files) {
            const r = rel(file)
            const text = overrides[r] ?? readFileSync(file, "utf8")
            const lines = text.split(/\r?\n/)
            for (let i = 0; i < lines.length; i++) {
                const line = lines[i]
                const named = markedClaims(line)
                if (line.includes(MARKER)) marked.push(`${r}:${i + 1}`)
                for (const claim of FORBIDDEN) {
                    if (!line.includes(claim)) continue
                    const at = `${r}:${i + 1}: ${claim}`
                    // The marker must NAME this claim. A marker for a different claim, or a bare
                    // marker, exempts nothing on this line.
                    if (named.includes(claim)) allowed.push(at)
                    else violations.push(at)
                }
            }
        }
        return { violations, allowed, marked, fileCount: files.length }
    }

    const readLib = (r: string) => readFileSync(path.join(LIB, ...r.split("/")), "utf8")

    it("no unmarked forbidden claim exists anywhere in lib/", () => {
        const { violations } = sweep()
        assert.deepEqual(violations, [], "forbidden claims must not reappear")
    })

    it("CONTROL: the sweep actually reads and matches — it finds the marked records", () => {
        // A clean result is also meaningless if the reader failed. This proves the instrument
        // discriminates: it DOES find the claims that legitimately remain, quoted to retire them.
        const { allowed } = sweep()
        assert.ok(allowed.length > 0, "the sweep must find the marked self-correcting records")
    })

    it("no STALE markers — every marker still names a claim present on its line", () => {
        // The exhaustiveness half, tightened: under per-claim marking a BARE marker names
        // nothing, so it is stale by construction rather than a silent licence.
        const { marked, allowed } = sweep()
        const covered = new Set(allowed.map((a) => a.slice(0, a.lastIndexOf(": "))))
        assert.deepEqual(
            marked.filter((m) => !covered.has(m)),
            [],
            "a marker naming no claim present on its line is stale and must be removed",
        )
    })

    it("REGRESSION: a DIFFERENT claim appended to a MARKED line FAILS", () => {
        // The halt-class blocker pass 3 found. `isMarked = line.includes(MARKER)` licensed the
        // whole LINE, so a different forbidden claim appended to a legitimately marked line
        // passed silently — materially wider than the same-line residual I had stated. Naming
        // the claim removes the region the exemption could over-cover.
        // Inserted BEFORE the marker, so it is present on the line but NOT named by it. (Adding
        // it after the marker would land inside the payload and read as named — which is the
        // correct verdict there: naming a claim is how an author asserts they assessed it.)
        const mutated = readLib("commands/reset.ts")
            .split(/\r?\n/)
            .map((l) => (l.includes(MARKER) ? l.replace(MARKER, `all context eligible ${MARKER}`) : l))
            .join("\n")
        const { violations } = sweep({ "commands/reset.ts": mutated })

        assert.ok(
            violations.some((v) => v.endsWith("all context eligible")),
            `a different claim on a marked line must be reported; got ${JSON.stringify(violations)}`,
        )
    })

    it("REGRESSION: a SECOND occurrence of an ALLOWED claim in the SAME file FAILS", () => {
        // The pass-2 blocker, still pinned: the pair-level rule licensed unbounded occurrences
        // of an allowed claim, so a live second occurrence passed — precisely where the reset
        // command text lives. A second occurrence is a new unmarked line.
        const mutated = readLib("commands/reset.ts") + "\n// all content eligible\n"
        const { violations } = sweep({ "commands/reset.ts": mutated })

        assert.ok(
            violations.some((v) => v.endsWith("all content eligible")),
            `the second occurrence must be reported; got ${JSON.stringify(violations)}`,
        )
    })

    it("CONTROL: a different-claim mutation on an UNMARKED line is still caught", () => {
        const mutated = readLib("commands/reset.ts") + "\n// all context eligible\n"
        const { violations } = sweep({ "commands/reset.ts": mutated })

        assert.ok(violations.some((v) => v.endsWith("all context eligible")))
    })

    it("CONTROL: the legitimate MARKED record still passes under the same rule", () => {
        // The negative pole. If the rule were too strict it would flag the retired records
        // themselves and the suite would fail for the wrong reason. Same sweep, opposite verdict.
        const { violations, allowed } = sweep()

        assert.ok(allowed.some((a) => a.startsWith("commands/reset.ts")))
        assert.ok(!violations.some((v) => v.startsWith("commands/reset.ts")))
    })

    it("the reset prompt surfaces claim no plateau", () => {
        // The scoped half of §7.6's plateau rule, where it genuinely applies.
        for (const f of ["prompts/reset.md", "prompts/_codegen/reset.generated.ts"]) {
            const text = readFileSync(path.join(LIB, f), "utf8")
            assert.ok(
                !text.includes("optimization-plateau"),
                `${f} must not attribute a plateau`,
            )
        }
    })
})


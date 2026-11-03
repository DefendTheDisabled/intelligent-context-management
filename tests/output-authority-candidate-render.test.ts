import { describe, it } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
    activeManagedCallIds,
    buildRawMessageIndex,
    candidateValuationText,
    candidateOverflowRecoverable,
    materializeActiveOutputFromCandidateStream,
    materializeCandidateActiveTable,
    modelPartDispositionFor,
    projectCandidateModelView,
    ProjectionIdentityMismatchError,
    selectCandidateActiveRevision,
    copyCandidateMessageForWrite,
    candidateCommitSurvival,
} from "../lib/state/output-authority-candidate-render.js"
import type { CandidateMaterializationSnapshot } from "../lib/state/output-authority-candidate-render.js"
import { buildOutputAuthorityMigrationCandidate } from "../lib/state/output-authority-migration-candidate.js"
import type { DecodedLegacyOutputAuthorityInput } from "../lib/state/output-authority-migration-candidate.js"
import { OutputAuthorityCandidateError } from "../lib/state/output-authority-candidate-validators.js"
import {
    applyManagement,
    REMOVED_QUESTION_INPUT_REPLACEMENT,
    REMOVED_TOOL_ERROR_INPUT_REPLACEMENT,
    REMOVED_TOOL_OUTPUT_REPLACEMENT,
} from "../lib/messages/apply-management.js"
import {
    getCanonicalBody,
    materializeActiveOutput,
    renderActiveOutputForTarget,
    resolveTargetIdentity,
    applyAppliedCallPlaceholders,
    deriveAppliedCallIndex,
} from "../lib/messages/active-representation.js"
import { createSessionState } from "../lib/state/state.js"
import { resolveOverflowTokenCounter } from "../lib/token-utils.js"
import { resolveStepOverflowCounter } from "../lib/messages/overflow-protection.js"
import { appliedCallCountingFor } from "../lib/messages/overflow-currency.js"
import { computeOrderedPartIdsFingerprint } from "../lib/state/fingerprints.js"
import { seedCurrentOutputRepresentation } from "./output-authority-fixtures.js"
import { fixture as appliedFixture, compress as appliedCompress, execute as appliedExecute,
    render as appliedRender, findTool as appliedTool } from "./cp077-fixture.js"
import type {
    ActiveOutput,
    ActiveRepresentationTable,
    CommitBoundary,
    MigrationBarrierRevision,
    OutputRepresentationState,
    RawMessageIndex,
    ToolRevision,
    ToolRevisionStream,
    WithParts,
} from "../lib/state/types.js"

// ================================================================
// CP-ctx-054 Addendum 1 Rev3, Lane 5 (§3.9 C2) — the inert candidate-domain output renderer and
// consumer projections. INERT: nothing under test here is called by any live producer, consumer,
// loader, saver, or restore path (see the module's own file header, and the static gate suite at
// the bottom of this file, which PROVES it rather than merely asserting it in prose).
//
// This suite proves the candidate engine (1) in isolation — the numeric-floor selector's
// floor/barrier behavior — and (2) in DIFFERENTIAL PARITY against the REAL live renderer
// (`applyManagement`/`materializeActiveOutput`), never against a second hand-written "expected"
// implementation that could drift from the real ones. Every differential fixture is built via the
// already-tested `buildOutputAuthorityMigrationCandidate` (Lane 4A) from the SAME flat seed the
// live `SessionState` receives, so both sides describe one real scenario, not two independently
// authored ones.
// ================================================================

// ----------------------------------------------------------------
// Harness — mirrors tests/output-authority-migration-candidate.test.ts's established conventions.
// ----------------------------------------------------------------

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
        manageNotification: "detailed",
        manageNotificationType: "chat",
        protectedFilePatterns: [],
        protectedUserMessages: true,
        compactionAuto: false,
        contextAwareness: {
            enabled: true,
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

function toolPart(
    callID: string,
    tool: string,
    status: "completed" | "error" | "pending",
    output: any = "ORIGINAL OUTPUT",
    input: any = { arg: "x" },
): any {
    return { type: "tool", callID, tool, id: `prt-${callID}`, state: { status, input, output } }
}

function userMessage(id = "u1", created = 100): WithParts {
    return {
        info: {
            id,
            sessionID: "ses_lane5",
            role: "user",
            agent: "test",
            model: { providerID: "t", modelID: "t" },
            time: { created },
            variant: "test",
        },
        parts: [{ type: "text", text: "go" }],
    } as WithParts
}

function assistantMessage(parts: any[], id = "a1", created = 200): WithParts {
    return {
        info: { id, sessionID: "ses_lane5", role: "assistant", time: { created } } as any,
        parts,
    } as WithParts
}

/** Ground truth: clone + the REAL live renderer, exactly as the migration-candidate suite's own
 *  `renderClone` helper does. Never a second hand-written "expected" renderer. */
function renderClone(state: any, messages: WithParts[]): WithParts[] {
    const copy = structuredClone(messages) as WithParts[]
    applyManagement(state, noopLogger, makeConfig(), copy)
    return copy
}

function findPart(rendered: readonly import("../lib/state/types.js").DeepReadonly<WithParts>[], messageId: string, callID: string): any {
    const msg = rendered.find((m) => m.info.id === messageId)
    if (!msg) return undefined
    return (msg.parts ?? []).find((p: any) => p.callID === callID)
}

function findMessage(rendered: readonly import("../lib/state/types.js").DeepReadonly<WithParts>[], messageId: string): import("../lib/state/types.js").DeepReadonly<WithParts> | undefined {
    return rendered.find((m) => m.info.id === messageId)
}

const fp = computeOrderedPartIdsFingerprint

function emptyCompressionView() {
    return { omittedMessageIds: new Set<string>(), compressedParentCallIds: new Set<string>(), activeBlocks: new Map() }
}
function emptyWithholdingView() {
    return { withheldCallIds: new Set<string>(), storageOnlyCallIds: new Set<string>() }
}
function emptyNativeCompactionView() {
    return { compactedCallIds: new Set<string>() }
}
function emptyViews() {
    return {
        compressionView: emptyCompressionView(),
        withholdingView: emptyWithholdingView(),
        nativeCompactionView: emptyNativeCompactionView(),
    }
}

/**
 * Narrowly typed (not the full `CommitBoundary` union) so the SAME helper satisfies both an
 * ordinary `ToolRevision.commit` (which accepts full `CommitBoundary`) and a
 * `MigrationBarrierRevision.commit` (restricted to `Extract<CommitBoundary,
 * {kind:"legacy-message"|"legacy-unanchored"}>`) without a cast at either call site.
 */
function legacyMessageCommit(messageId: string): Extract<CommitBoundary, { kind: "legacy-message" }> {
    return { kind: "legacy-message", messageId }
}

/** A minimal `DecodedLegacyOutputAuthorityInput` fixture — the same shape
 *  `decodeLegacyOutputAuthorityInput` produces, constructed directly since these tests exercise
 *  `buildOutputAuthorityMigrationCandidate` (already Lane-4A-tested), not the decoder. */
function legacyInput(overrides: Partial<DecodedLegacyOutputAuthorityInput> = {}): DecodedLegacyOutputAuthorityInput {
    return {
        toolIds: new Set<string>(),
        origins: new Map(),
        extractDistillReplacements: new Map(),
        revisions: {},
        overflowWithheldCallIds: new Set<string>(),
        ...overrides,
    }
}

/**
 * Runs ONE flat-form scenario through both the real v6 renderer and the candidate path, from the
 * SAME underlying flat facts, and asserts byte-identical rendered part bytes (or, for a full-part
 * removal, byte-identical message ABSENCE). This is the decisive differential control: it proves
 * the candidate engine reproduces the real system's RENDERED BYTES for a real scenario, never
 * merely that a hand-authored "expected" value matches a hand-authored candidate.
 *
 * DELIBERATELY DOES NOT ALSO COMPARE AGAINST `materializeActiveOutput`/`buildManagementActiveView`
 * called with `journal: state.manage.revisions[callId]` as a second "ground truth". That journal
 * is EMPTY for a `seedCurrentOutputRepresentation`-only fixture (that helper seeds exactly the
 * flat fields `applyManagement`'s five mutators read, per its own doc comment, and deliberately
 * not `manage.revisions`) — so today's real `materializeActiveOutput`/`buildManagementActiveView`
 * genuinely and CORRECTLY reports `raw-terminal` for these scenarios. That is not a bug to match;
 * it is exactly Finding C's own point (the journal-based materializer does not yet see what the
 * flat mutators show). Asserting parity against it would test the wrong invariant. Each call site
 * instead asserts the candidate's `ActiveOutput.kind` against its semantically-expected value
 * directly (see the "legacy-opaque" tests below for the DIFFERENT case where a real journal entry
 * exists on both sides and a live/candidate `ActiveOutput` comparison IS meaningful).
 */
function runDifferentialScenario(input: {
    callId: string
    tool: string
    status: "completed" | "error"
    output?: any
    partInput?: any
    seedToolIds: boolean
    replacement?: string
    expectFullPartRemoval?: boolean
}): { liveRendered: WithParts[]; candidateRendered: readonly import("../lib/state/types.js").DeepReadonly<WithParts>[]; candidateActive: ActiveOutput } {
    const messageId = `msg-${input.callId}`
    const messages: WithParts[] = [
        userMessage(),
        assistantMessage([toolPart(input.callId, input.tool, input.status, input.output, input.partInput)], messageId),
    ]

    const state = createSessionState()
    if (input.seedToolIds || input.replacement !== undefined) {
        seedCurrentOutputRepresentation(state, {
            callId: input.callId,
            managed: input.seedToolIds,
            replacement: input.replacement,
        })
    }
    const liveRendered = renderClone(state, messages)

    const candidate = buildOutputAuthorityMigrationCandidate(
        legacyInput({
            toolIds: input.seedToolIds ? new Set([input.callId]) : new Set(),
            extractDistillReplacements:
                input.replacement !== undefined ? new Map([[input.callId, input.replacement]]) : new Map(),
        }),
        messages,
    ).candidate

    const raw = buildRawMessageIndex(messages)
    const snapshot: CandidateMaterializationSnapshot = {
        raw,
        targetCallIds: [input.callId],
        state: candidate,
        ...emptyViews(),
    }
    const table = materializeCandidateActiveTable(snapshot, fp)
    const candidateRendered = projectCandidateModelView(messages, table).map(copyCandidateMessageForWrite)
    // CP-ctx-077 is deliberately outside the sealed candidate projection, on BOTH sides
    // of this oracle. Keyless historical seeds still produce an empty applied-call index.
    applyAppliedCallPlaceholders(candidateRendered, deriveAppliedCallIndex(
        state.outputAuthority, state.manage.regionRevisions, candidateCommitSurvival(raw, fp),
    ), new Set(), { counter: resolveOverflowTokenCounter({}) })
    const candidateActive = table.get(input.callId)!

    if (input.expectFullPartRemoval) {
        assert.equal(findMessage(liveRendered, messageId), undefined, "live: message should be fully removed")
        assert.equal(findMessage(candidateRendered, messageId), undefined, "candidate: message should be fully removed")
    } else {
        const livePart = findPart(liveRendered, messageId, input.callId)
        const candidatePart = findPart(candidateRendered, messageId, input.callId)
        assert.ok(livePart, "live part must exist")
        assert.ok(candidatePart, "candidate part must exist")
        assert.deepEqual(candidatePart.state.output, livePart.state.output, "output bytes must match")
        assert.deepEqual(candidatePart.state.input, livePart.state.input, "input bytes must match")
    }

    return { liveRendered, candidateRendered, candidateActive }
}

it("CP077 candidate oracle applies the same authoring-input presentation after canonical projection", async () => {
    const f = appliedFixture()
    await appliedCompress(f)
    await appliedExecute(f)
    const raw = buildRawMessageIndex(f.raw)
    const author = f.raw.filter((m) => m.info.id === "compress-author")
    const table = materializeCandidateActiveTable({ raw, targetCallIds: raw.orderedToolCallIds,
        state: f.state.outputAuthority.outputs, ...emptyViews() }, fp)
    const oracle = projectCandidateModelView(author, table).map(copyCandidateMessageForWrite)
    applyAppliedCallPlaceholders(oracle, deriveAppliedCallIndex(f.state.outputAuthority,
        f.state.manage.regionRevisions, candidateCommitSurvival(raw, fp)), new Set(),
        appliedCallCountingFor(f.state, resolveStepOverflowCounter(f.state, f.config, f.raw)))
    assert.deepEqual(appliedTool(oracle, "compress-call").state.input,
        appliedTool(appliedRender(f, f.raw), "compress-call").state.input)
    assert.notDeepEqual(appliedTool(oracle, "compress-call").state.input,
        appliedTool(f.raw, "compress-call").state.input, "the fixture actually changes its input")
})

// ================================================================
// 1. selectCandidateActiveRevision — numeric-floor selection (Addendum §3.11.1 render-time half)
// ================================================================

describe("selectCandidateActiveRevision", () => {
    it("no stream at all -> raw/no-stream (an empty authority MAP is itself authoritative)", () => {
        const raw = buildRawMessageIndex([])
        const result = selectCandidateActiveRevision(undefined, raw, fp)
        assert.deepEqual(result, { kind: "raw", reason: "no-stream" })
    })

    it("a present-but-EMPTY stream is malformed and fails closed (Lane 2 forbids it structurally)", () => {
        const raw = buildRawMessageIndex([])
        assert.throws(
            () => selectCandidateActiveRevision({ revisions: [], renderFrom: 0 }, raw, fp),
            OutputAuthorityCandidateError,
        )
    })

    it("non-migrated stream: newest surviving revision wins over an older surviving one", () => {
        const messages = [assistantMessage([], "M-OLD"), assistantMessage([], "M-NEW")]
        const raw = buildRawMessageIndex(messages)
        const stream: ToolRevisionStream = {
            revisions: [
                { representation: { kind: "prune" }, commit: legacyMessageCommit("M-OLD"), source: "prune" },
                { representation: { kind: "extract-distill", text: "NEWER" }, commit: legacyMessageCommit("M-NEW"), source: "extract-distill" },
            ],
            renderFrom: 0,
        }
        const result = selectCandidateActiveRevision(stream, raw, fp)
        assert.equal(result.kind, "representation")
        if (result.kind !== "representation") throw new Error("unreachable")
        assert.deepEqual(result.representation, { kind: "extract-distill", text: "NEWER" })
        assert.equal(result.sourceIndex, 1)
        assert.equal(result.isBarrier, false)
    })

    it("a DORMANT pre-floor row is NEVER inspected, even though it would itself survive", () => {
        // Index 0 (below renderFrom) would survive if inspected; index 1 is the migration
        // barrier AT the floor, and its own commit dies. The discriminating property: a naive
        // "search the whole array" selector would find index 0 and wrongly report it live. This
        // selector must report raw instead — the floor is a validated property of the stream
        // (Lane 2 requires a non-zero renderFrom to point exactly at a real barrier), not merely
        // an index a test can assert without one.
        const messages = [assistantMessage([], "M-DORMANT-SURVIVES")]
        const raw = buildRawMessageIndex(messages)
        const barrier: MigrationBarrierRevision = {
            source: "migration-barrier",
            representation: { kind: "raw-baseline" },
            commit: legacyMessageCommit("M-GONE"), // dies: "M-GONE" is not in raw
        }
        const stream: ToolRevisionStream = {
            revisions: [
                { representation: { kind: "prune" }, commit: legacyMessageCommit("M-DORMANT-SURVIVES"), source: "prune" },
                barrier,
            ],
            renderFrom: 1,
        }
        const result = selectCandidateActiveRevision(stream, raw, fp)
        assert.deepEqual(result, { kind: "raw", reason: "no-surviving-revision" })
    })

    it("migration barrier retained and surviving, ordinary representation -> selected", () => {
        const messages = [assistantMessage([], "M-BAR")]
        const raw = buildRawMessageIndex(messages)
        const barrier: MigrationBarrierRevision = {
            source: "migration-barrier",
            representation: { kind: "legacy-opaque", form: "edit", text: "OLD EDIT" },
            commit: legacyMessageCommit("M-BAR"),
        }
        const stream: ToolRevisionStream = { revisions: [barrier], renderFrom: 0 }
        const result = selectCandidateActiveRevision(stream, raw, fp)
        assert.equal(result.kind, "representation")
        if (result.kind !== "representation") throw new Error("unreachable")
        assert.deepEqual(result.representation, { kind: "legacy-opaque", form: "edit", text: "OLD EDIT" })
        assert.equal(result.isBarrier, true)
        assert.equal(result.sourceIndex, 0)
    })

    it("migration barrier with raw-baseline representation, surviving -> raw-baseline (never body reach)", () => {
        const messages = [assistantMessage([], "M-RB")]
        const raw = buildRawMessageIndex(messages)
        const barrier: MigrationBarrierRevision = {
            source: "migration-barrier",
            representation: { kind: "raw-baseline" },
            commit: legacyMessageCommit("M-RB"),
        }
        const result = selectCandidateActiveRevision({ revisions: [barrier], renderFrom: 0 }, raw, fp)
        assert.deepEqual(result, { kind: "raw-baseline", sourceIndex: 0 })
    })

    it("migration barrier dies -> raw, with no fallback to any pre-floor row (there is none here)", () => {
        const raw = buildRawMessageIndex([]) // "M-DEAD" resolves in no message
        const barrier: MigrationBarrierRevision = {
            source: "migration-barrier",
            representation: { kind: "prune" },
            commit: legacyMessageCommit("M-DEAD"),
        }
        const result = selectCandidateActiveRevision({ revisions: [barrier], renderFrom: 0 }, raw, fp)
        assert.deepEqual(result, { kind: "raw", reason: "no-surviving-revision" })
    })

    it("later post-floor revision survives -> wins over the (unreached) barrier", () => {
        const messages = [assistantMessage([], "M-LATER")]
        const raw = buildRawMessageIndex(messages)
        const barrier: MigrationBarrierRevision = {
            source: "migration-barrier",
            representation: { kind: "raw-baseline" },
            commit: legacyMessageCommit("M-BAR-UNREACHED"), // would also die, but must not even be checked
        }
        const stream: ToolRevisionStream = {
            revisions: [barrier, { representation: { kind: "prune" }, commit: legacyMessageCommit("M-LATER"), source: "prune" }],
            renderFrom: 0,
        }
        const result = selectCandidateActiveRevision(stream, raw, fp)
        assert.equal(result.kind, "representation")
        if (result.kind !== "representation") throw new Error("unreachable")
        assert.equal(result.isBarrier, false)
        assert.equal(result.sourceIndex, 1)
    })

    it("later post-floor revision DIES -> falls back to the surviving barrier at the floor", () => {
        const messages = [assistantMessage([], "M-BAR-SURVIVES")]
        const raw = buildRawMessageIndex(messages)
        const barrier: MigrationBarrierRevision = {
            source: "migration-barrier",
            representation: { kind: "prune" },
            commit: legacyMessageCommit("M-BAR-SURVIVES"),
        }
        const stream: ToolRevisionStream = {
            revisions: [barrier, { representation: { kind: "extract-distill", text: "X" }, commit: legacyMessageCommit("M-GONE"), source: "extract-distill" }],
            renderFrom: 0,
        }
        const result = selectCandidateActiveRevision(stream, raw, fp)
        assert.equal(result.kind, "representation")
        if (result.kind !== "representation") throw new Error("unreachable")
        assert.equal(result.isBarrier, true)
        assert.equal(result.sourceIndex, 0)
    })

    it("malformed renderFrom (out of bounds) fails closed rather than clamping", () => {
        const raw = buildRawMessageIndex([])
        assert.throws(
            () =>
                selectCandidateActiveRevision(
                    { revisions: [{ representation: { kind: "prune" }, commit: { kind: "legacy-unanchored" }, source: "prune" }], renderFrom: 5 },
                    raw,
                    fp,
                ),
            OutputAuthorityCandidateError,
        )
    })

    it("malformed stream (renderFrom points at a non-barrier row) fails closed", () => {
        const raw = buildRawMessageIndex([])
        const stream: any = {
            revisions: [
                { representation: { kind: "prune" }, commit: { kind: "legacy-unanchored" }, source: "prune" },
                { source: "migration-barrier", representation: { kind: "raw-baseline" }, commit: { kind: "legacy-unanchored" } },
            ],
            renderFrom: 0, // does not point at the barrier (index 1)
        }
        assert.throws(() => selectCandidateActiveRevision(stream, raw, fp), OutputAuthorityCandidateError)
    })
})

// ================================================================
// 2. materializeActiveOutputFromCandidateStream — AM-5 precedence, candidate-domain half
// ================================================================

describe("materializeActiveOutputFromCandidateStream — precedence over a candidate stream", () => {
    function targetFixture(callId: string, tool = "bash", status: "completed" | "error" = "completed") {
        const message = assistantMessage([toolPart(callId, tool, status)], "M-TGT")
        const raw = buildRawMessageIndex([message])
        return { raw, identity: resolveTargetIdentity(raw, callId) }
    }

    it("absent identity short-circuits regardless of any stream content", () => {
        const raw = buildRawMessageIndex([])
        const identity = resolveTargetIdentity(raw, "ghost")
        const stream: ToolRevisionStream = {
            revisions: [{ representation: { kind: "prune" }, commit: { kind: "legacy-unanchored" }, source: "prune" }],
            renderFrom: 0,
        }
        const active = materializeActiveOutputFromCandidateStream({
            identity,
            stream,
            snapshot: { raw, ...emptyViews() },
            fingerprintOrderedPartIds: fp,
        })
        assert.deepEqual(active, { kind: "absent", callID: "ghost", reason: "missing-target" })
    })

    it("compressed-parent overrides even a visible, surviving representation", () => {
        const { raw, identity } = targetFixture("c1")
        const stream: ToolRevisionStream = {
            revisions: [{ representation: { kind: "extract-distill", text: "SHOULD NOT SHOW" }, commit: { kind: "legacy-unanchored" }, source: "extract-distill" }],
            renderFrom: 0,
        }
        const active = materializeActiveOutputFromCandidateStream({
            identity,
            stream,
            snapshot: { raw, compressionView: { ...emptyCompressionView(), compressedParentCallIds: new Set(["c1"]) }, ...emptyWithholdingView(), nativeCompactionView: emptyNativeCompactionView() } as any,
            fingerprintOrderedPartIds: fp,
        })
        assert.equal(active.kind, "external-bodyless")
        if (active.kind === "external-bodyless") assert.equal(active.reason, "compressed-parent")
    })

    it("overflow-withheld overrides even a visible, surviving representation", () => {
        const { raw, identity } = targetFixture("c2")
        const stream: ToolRevisionStream = {
            revisions: [{ representation: { kind: "prune" }, commit: { kind: "legacy-unanchored" }, source: "prune" }],
            renderFrom: 0,
        }
        const active = materializeActiveOutputFromCandidateStream({
            identity,
            stream,
            snapshot: { raw, compressionView: emptyCompressionView(), withholdingView: { withheldCallIds: new Set(["c2"]), storageOnlyCallIds: new Set() }, nativeCompactionView: emptyNativeCompactionView() },
            fingerprintOrderedPartIds: fp,
        })
        assert.equal(active.kind, "external-bodyless")
        if (active.kind === "external-bodyless") assert.equal(active.reason, "overflow-withheld")
    })

    it("native-compacted overrides even a visible, surviving representation", () => {
        const { raw, identity } = targetFixture("c3")
        const active = materializeActiveOutputFromCandidateStream({
            identity,
            stream: undefined,
            snapshot: { raw, compressionView: emptyCompressionView(), withholdingView: emptyWithholdingView(), nativeCompactionView: { compactedCallIds: new Set(["c3"]) } },
            fingerprintOrderedPartIds: fp,
        })
        assert.equal(active.kind, "external-bodyless")
        if (active.kind === "external-bodyless") assert.equal(active.reason, "native-compacted")
    })

    it("nonterminal short-circuits BEFORE any representation is consulted", () => {
        const { raw, identity } = targetFixture("c4", "bash", "completed")
        // Build a genuinely nonterminal target instead (pending status).
        const message = assistantMessage([toolPart("c4", "bash", "pending")], "M-PEND")
        const pendingRaw = buildRawMessageIndex([message])
        const pendingIdentity = resolveTargetIdentity(pendingRaw, "c4")
        const stream: ToolRevisionStream = {
            revisions: [{ representation: { kind: "prune" }, commit: { kind: "legacy-unanchored" }, source: "prune" }],
            renderFrom: 0,
        }
        const active = materializeActiveOutputFromCandidateStream({
            identity: pendingIdentity,
            stream,
            snapshot: { raw: pendingRaw, ...emptyViews() },
            fingerprintOrderedPartIds: fp,
        })
        assert.equal(active.kind, "nonterminal")
    })

    it("INTEGRATION-REVIEW CORRECTION: a MALFORMED stream on an ALSO-bodyless occurrence does not throw (proves lazy selection is load-bearing, not stylistic)", () => {
        // A renderFrom of 99 on a 1-revision stream is malformed (Lane 2's validator throws on
        // it). Before the fix, materializeActiveOutputFromCandidateStream called
        // selectCandidateActiveRevision -- which validates the stream -- EAGERLY, before
        // renderActiveOutputForTarget's bodyless checks ever ran. This occurrence is
        // compressed-parent and therefore never actually needs its stream inspected at all -- but
        // the eager call would have thrown regardless, turning a harmless dormant defect into a
        // hard failure. The fix makes stream resolution lazy: the thunk is invoked only if/when
        // the shared renderer reaches "no bodyless/nonterminal reason found, need a
        // representation" -- which a compressed-parent occurrence never does.
        const { raw, identity } = targetFixture("c5")
        const malformedStream: ToolRevisionStream = {
            revisions: [{ representation: { kind: "prune" }, commit: { kind: "legacy-unanchored" }, source: "prune" }],
            renderFrom: 99, // out of bounds -- would throw if validated/inspected
        }
        const active = materializeActiveOutputFromCandidateStream({
            identity,
            stream: malformedStream,
            snapshot: {
                raw,
                compressionView: { ...emptyCompressionView(), compressedParentCallIds: new Set(["c5"]) },
                withholdingView: emptyWithholdingView(),
                nativeCompactionView: emptyNativeCompactionView(),
            },
            fingerprintOrderedPartIds: fp,
        })
        assert.equal(active.kind, "external-bodyless") // must NOT throw
        if (active.kind === "external-bodyless") assert.equal(active.reason, "compressed-parent")
    })
})

// ================================================================
// 2b. renderActiveOutputForTarget — lazy representation resolution (integration-review correction)
// ================================================================

describe("renderActiveOutputForTarget — lazy representation resolution (integration-review correction)", () => {
    it("a bodyless (compressed-parent) target NEVER invokes the representation resolver", () => {
        const message = assistantMessage([toolPart("lazy1", "bash", "completed")], "M-LAZY1")
        const raw = buildRawMessageIndex([message])
        const identity = resolveTargetIdentity(raw, "lazy1")
        assert.equal(identity.kind, "present")
        if (identity.kind !== "present") return
        let calls = 0
        const throwingResolver = (): any => {
            calls++
            throw new Error("resolver must not be invoked for a bodyless target")
        }
        const address = { callID: "lazy1", parentMessageId: "M-LAZY1", partId: identity.target.partId }
        const active = renderActiveOutputForTarget(identity.target, address, throwingResolver, {
            compressionView: { ...emptyCompressionView(), compressedParentCallIds: new Set(["lazy1"]) },
            withholdingView: emptyWithholdingView(),
            nativeCompactionView: emptyNativeCompactionView(),
        })
        assert.equal(active.kind, "external-bodyless")
        assert.equal(calls, 0, "the resolver must not have been called")
    })

    it("a nonterminal target NEVER invokes the representation resolver", () => {
        const message = assistantMessage([toolPart("lazy2", "bash", "pending")], "M-LAZY2")
        const raw = buildRawMessageIndex([message])
        const identity = resolveTargetIdentity(raw, "lazy2")
        assert.equal(identity.kind, "present")
        if (identity.kind !== "present") return
        let calls = 0
        const throwingResolver = (): any => {
            calls++
            throw new Error("resolver must not be invoked for a nonterminal target")
        }
        const address = { callID: "lazy2", parentMessageId: "M-LAZY2", partId: identity.target.partId }
        const active = renderActiveOutputForTarget(identity.target, address, throwingResolver, emptyViews())
        assert.equal(active.kind, "nonterminal")
        assert.equal(calls, 0, "the resolver must not have been called")
    })

    it("a genuinely live (raw-terminal) target DOES invoke the resolver exactly once", () => {
        const message = assistantMessage([toolPart("lazy3", "bash", "completed")], "M-LAZY3")
        const raw = buildRawMessageIndex([message])
        const identity = resolveTargetIdentity(raw, "lazy3")
        assert.equal(identity.kind, "present")
        if (identity.kind !== "present") return
        let calls = 0
        const resolver = (): any => {
            calls++
            return null
        }
        const address = { callID: "lazy3", parentMessageId: "M-LAZY3", partId: identity.target.partId }
        const active = renderActiveOutputForTarget(identity.target, address, resolver, emptyViews())
        assert.equal(active.kind, "raw-terminal")
        assert.equal(calls, 1, "the resolver MUST be called exactly once for a genuinely live target")
    })
})

describe("materializeCandidateActiveTable — whole-state validation", () => {
    it("rejects a malformed authority marker before materializing anything", () => {
        const raw = buildRawMessageIndex([])
        const badState = { outputRepresentationAuthority: "flat", revisions: {}, unresolvedLegacyOutputBaselines: [] } as unknown as OutputRepresentationState
        assert.throws(
            () => materializeCandidateActiveTable({ raw, targetCallIds: ["x"], state: badState, ...emptyViews() }, fp),
            OutputAuthorityCandidateError,
        )
    })

    it("a quarantined unresolvedLegacyOutputBaselines entry is validated but NEVER materialized or consulted", () => {
        const message = assistantMessage([toolPart("q-live", "bash", "completed", "LIVE RAW")], "M-Q")
        const raw = buildRawMessageIndex([message])
        // "q-live" is BOTH a live raw target AND (adversarially) named in the quarantine list with
        // a `marked:true`/`replacement` that, if consulted, would wrongly suppress or replace it.
        const state: OutputRepresentationState = {
            outputRepresentationAuthority: "journal",
            revisions: {},
            unresolvedLegacyOutputBaselines: [{ callId: "q-live", marked: true, replacement: "SHOULD NEVER APPEAR", revisions: [] }],
        }
        const table = materializeCandidateActiveTable({ raw, targetCallIds: ["q-live"], state, ...emptyViews() }, fp)
        const active = table.get("q-live")!
        assert.equal(active.kind, "raw-terminal")
        assert.equal(getCanonicalBody(active), "LIVE RAW")
    })
})

// ================================================================
// 3. Differential parity vs the real v6 renderer — every current flat form
// ================================================================

describe("differential parity vs the real v6 renderer/materializer", () => {
    it("ordinary completed prune", () => {
        const { candidateActive } = runDifferentialScenario({ callId: "ord1", tool: "bash", status: "completed", seedToolIds: true })
        assert.equal(candidateActive.kind, "journal-prune")
    })

    it("question completed -> input scrub only (output untouched)", () => {
        const { liveRendered, candidateActive } = runDifferentialScenario({
            callId: "q1",
            tool: "question",
            status: "completed",
            partInput: { questions: ["a?"] },
            seedToolIds: true,
        })
        const part = findPart(liveRendered, "msg-q1", "q1")
        assert.equal(part.state.input.questions, REMOVED_QUESTION_INPUT_REPLACEMENT)
        assert.equal(candidateActive.kind, "journal-prune")
        if (candidateActive.kind === "journal-prune") assert.equal(candidateActive.representation.kind, "question-input-scrub")
    })

    it("question error -> generic error-input scrub (not the completed-only question path)", () => {
        const { candidateActive } = runDifferentialScenario({
            callId: "q2",
            tool: "question",
            status: "error",
            partInput: { questions: ["a?"] },
            seedToolIds: true,
        })
        assert.equal(candidateActive.kind, "journal-prune")
        if (candidateActive.kind === "journal-prune") assert.equal(candidateActive.representation.kind, "question-error-input-scrub")
    })

    it("ordinary error scrub", () => {
        const { candidateActive } = runDifferentialScenario({ callId: "err1", tool: "bash", status: "error", partInput: { cmd: "x" }, seedToolIds: true })
        assert.equal(candidateActive.kind, "journal-prune")
        if (candidateActive.kind === "journal-prune") assert.equal(candidateActive.representation.kind, "error-input-scrub")
    })

    it("edit completed -> whole part AND (empty) message removed", () => {
        const { candidateActive } = runDifferentialScenario({ callId: "e1", tool: "edit", status: "completed", seedToolIds: true, expectFullPartRemoval: true })
        assert.equal(candidateActive.kind, "journal-part-removed")
    })

    it("write error -> whole part removed at ANY status", () => {
        const { candidateActive } = runDifferentialScenario({ callId: "w1", tool: "write", status: "error", seedToolIds: true, expectFullPartRemoval: true })
        assert.equal(candidateActive.kind, "journal-part-removed")
    })

    it("extract-distill replacement", () => {
        const { liveRendered, candidateActive } = runDifferentialScenario({
            callId: "d1",
            tool: "bash",
            status: "completed",
            seedToolIds: true,
            replacement: "DISTILLED TEXT",
        })
        assert.equal(findPart(liveRendered, "msg-d1", "d1").state.output, "DISTILLED TEXT")
        assert.equal(candidateActive.kind, "journal-body")
    })

    it("raw / no-op — never seeded, both sides render byte-identical raw output", () => {
        const { candidateActive } = runDifferentialScenario({ callId: "raw1", tool: "bash", status: "completed", seedToolIds: false })
        assert.equal(candidateActive.kind, "raw-terminal")
    })

    it("legacy-opaque edit/write form: direct stream construction, parity against a live equivalent journal", () => {
        const message = assistantMessage([toolPart("lo1", "edit", "completed")], "M-LO1")
        const raw = buildRawMessageIndex([message])
        const legacyRevision: ToolRevision = {
            representation: { kind: "legacy-opaque", form: "edit", text: "OLD EDIT REPLACEMENT" },
            commit: legacyMessageCommit("M-LO1"),
        }

        const liveActive = materializeActiveOutput({
            identity: resolveTargetIdentity(raw, "lo1"),
            journal: [legacyRevision],
            snapshot: { raw, ...emptyViews() },
            fingerprintOrderedPartIds: fp,
        })
        const candidateActive = materializeActiveOutputFromCandidateStream({
            identity: resolveTargetIdentity(raw, "lo1"),
            stream: { revisions: [legacyRevision], renderFrom: 0 },
            snapshot: { raw, ...emptyViews() },
            fingerprintOrderedPartIds: fp,
        })

        assert.equal(liveActive.kind, "legacy-opaque-edit-write")
        assert.deepEqual(candidateActive, liveActive)
    })

    it("legacy-opaque question form: direct stream construction, parity against a live equivalent journal", () => {
        const message = assistantMessage([toolPart("lo2", "question", "completed")], "M-LO2")
        const raw = buildRawMessageIndex([message])
        const legacyRevision: ToolRevision = {
            representation: { kind: "legacy-opaque", form: "question", text: "OLD Q REPLACEMENT", questionInput: "scrubbed" },
            commit: legacyMessageCommit("M-LO2"),
        }
        const liveActive = materializeActiveOutput({
            identity: resolveTargetIdentity(raw, "lo2"),
            journal: [legacyRevision],
            snapshot: { raw, ...emptyViews() },
            fingerprintOrderedPartIds: fp,
        })
        const candidateActive = materializeActiveOutputFromCandidateStream({
            identity: resolveTargetIdentity(raw, "lo2"),
            stream: { revisions: [legacyRevision], renderFrom: 0 },
            snapshot: { raw, ...emptyViews() },
            fingerprintOrderedPartIds: fp,
        })
        assert.equal(liveActive.kind, "legacy-opaque-question")
        assert.deepEqual(candidateActive, liveActive)
    })
})

// ================================================================
// 4. Model/body parity from one table, and no-input-mutation
// ================================================================

describe("model/body parity and non-mutation", () => {
    it("projected replaced bytes equal getCanonicalBody(active) for the SAME table entry", () => {
        const message = assistantMessage([toolPart("p1", "bash", "completed")], "M-P1")
        const messages = [message]
        const raw = buildRawMessageIndex(messages)
        const stream: ToolRevisionStream = {
            revisions: [{ representation: { kind: "extract-distill", text: "PARITY TEXT" }, commit: { kind: "legacy-unanchored" }, source: "extract-distill" }],
            renderFrom: 0,
        }
        const candidate: OutputRepresentationState = {
            outputRepresentationAuthority: "journal",
            revisions: { p1: stream },
            unresolvedLegacyOutputBaselines: [],
        }
        const snapshot: CandidateMaterializationSnapshot = { raw, targetCallIds: ["p1"], state: candidate, ...emptyViews() }
        const table = materializeCandidateActiveTable(snapshot, fp)
        const active = table.get("p1")!
        const rendered = projectCandidateModelView(messages, table)
        const renderedPart = findPart(rendered, "M-P1", "p1")
        assert.equal(renderedPart.state.output, getCanonicalBody(active))
        assert.equal(getCanonicalBody(active), "PARITY TEXT")
    })

    it("projectCandidateModelView never mutates its input messages", () => {
        const message = assistantMessage([toolPart("m1", "bash", "completed")], "M-M1")
        const messages = [message]
        const before = structuredClone(messages)
        const raw = buildRawMessageIndex(messages)
        const candidate: OutputRepresentationState = {
            outputRepresentationAuthority: "journal",
            revisions: {
                m1: { revisions: [{ representation: { kind: "prune" }, commit: { kind: "legacy-unanchored" }, source: "prune" }], renderFrom: 0 },
            },
            unresolvedLegacyOutputBaselines: [],
        }
        const snapshot: CandidateMaterializationSnapshot = { raw, targetCallIds: ["m1"], state: candidate, ...emptyViews() }
        const table = materializeCandidateActiveTable(snapshot, fp)
        projectCandidateModelView(messages, table)
        assert.deepEqual(messages, before)
    })

    it("preserves message and part order; an occurrence absent from the table is left byte-identical", () => {
        const other = toolPart("untracked", "bash", "completed", "UNTOUCHED")
        const tracked = toolPart("tracked1", "bash", "completed")
        const messages = [assistantMessage([other, tracked], "M-ORDER")]
        const raw = buildRawMessageIndex(messages)
        const candidate: OutputRepresentationState = {
            outputRepresentationAuthority: "journal",
            revisions: {
                tracked1: { revisions: [{ representation: { kind: "prune" }, commit: { kind: "legacy-unanchored" }, source: "prune" }], renderFrom: 0 },
            },
            unresolvedLegacyOutputBaselines: [],
        }
        const snapshot: CandidateMaterializationSnapshot = { raw, targetCallIds: ["tracked1"], state: candidate, ...emptyViews() }
        const table = materializeCandidateActiveTable(snapshot, fp)
        const rendered = projectCandidateModelView(messages, table)
        const parts = rendered[0].parts as any[]
        assert.equal(parts.length, 2)
        assert.equal(parts[0].callID, "untracked")
        assert.equal(parts[0].state.output, "UNTOUCHED")
        assert.equal(parts[1].callID, "tracked1")
        assert.equal(parts[1].state.output, REMOVED_TOOL_OUTPUT_REPLACEMENT)
    })

    it("external-bodyless (leave-for-presentation) leaves the part's raw bytes untouched at this layer", () => {
        const messages = [assistantMessage([toolPart("wh1", "bash", "completed", "RAW BYTES")], "M-WH1")]
        const raw = buildRawMessageIndex(messages)
        const snapshot: CandidateMaterializationSnapshot = {
            raw,
            targetCallIds: ["wh1"],
            state: { outputRepresentationAuthority: "journal", revisions: {}, unresolvedLegacyOutputBaselines: [] },
            compressionView: emptyCompressionView(),
            withholdingView: { withheldCallIds: new Set(["wh1"]), storageOnlyCallIds: new Set() },
            nativeCompactionView: emptyNativeCompactionView(),
        }
        const table = materializeCandidateActiveTable(snapshot, fp)
        assert.equal(table.get("wh1")!.kind, "external-bodyless")
        const rendered = projectCandidateModelView(messages, table)
        assert.equal(findPart(rendered, "M-WH1", "wh1").state.output, "RAW BYTES")
    })

    it("journal-part-removed cascades message removal when it was the only part", () => {
        const messages = [assistantMessage([toolPart("rm1", "edit", "completed")], "M-RM1")]
        const raw = buildRawMessageIndex(messages)
        const candidate: OutputRepresentationState = {
            outputRepresentationAuthority: "journal",
            revisions: { rm1: { revisions: [{ representation: { kind: "prune" }, commit: { kind: "legacy-unanchored" }, source: "prune" }], renderFrom: 0 } },
            unresolvedLegacyOutputBaselines: [],
        }
        const snapshot: CandidateMaterializationSnapshot = { raw, targetCallIds: ["rm1"], state: candidate, ...emptyViews() }
        const table = materializeCandidateActiveTable(snapshot, fp)
        assert.equal(table.get("rm1")!.kind, "journal-part-removed")
        const rendered = projectCandidateModelView(messages, table)
        assert.equal(findMessage(rendered, "M-RM1"), undefined)
    })

    it("ALIAS CONTROL (integration-review correction): mutating the projected raw-terminal part after return does not mutate the original input", () => {
        const message = assistantMessage([toolPart("alias1", "bash", "completed", "ORIGINAL")], "M-ALIAS1")
        const messages = [message]
        const raw = buildRawMessageIndex(messages)
        const candidate: OutputRepresentationState = {
            outputRepresentationAuthority: "journal",
            revisions: {}, // no stream for "alias1" -> raw-terminal
            unresolvedLegacyOutputBaselines: [],
        }
        const snapshot: CandidateMaterializationSnapshot = { raw, targetCallIds: ["alias1"], state: candidate, ...emptyViews() }
        const table = materializeCandidateActiveTable(snapshot, fp)
        assert.equal(table.get("alias1")!.kind, "raw-terminal")
        const rendered = projectCandidateModelView(messages, table)
        const renderedPart = findPart(rendered, "M-ALIAS1", "alias1")
        assert.ok(renderedPart, "rendered raw-terminal part must exist")
        // Mutate the RETURNED projection's part.
        renderedPart.state.output = "MUTATED AFTER RETURN"
        // The ORIGINAL caller-owned input message's part must be untouched -- true only if
        // "unchanged" pushed an independent clone rather than aliasing target.rawPart. Before the
        // fix (raw-terminal -> "replace" -> push active.canonicalPart === target.rawPart, an
        // uncloned reference into the SAME messages array used to build `raw`), this assertion
        // would have failed: the mutation above would have reached the original too.
        const originalPart = (messages[0].parts as any[])[0]
        assert.equal(originalPart.state.output, "ORIGINAL", "mutating the projection output must not reach back into the caller's input")
    })

    it("ALIAS CONTROL (integration hardening, replace path): mutating a projected journal-body REPLACEMENT part after return does not mutate the table's own canonicalPart, nor a second projection from the same table", () => {
        const message = assistantMessage([toolPart("rep1", "bash", "completed")], "M-REP1")
        const messages = [message]
        const raw = buildRawMessageIndex(messages)
        const candidate: OutputRepresentationState = {
            outputRepresentationAuthority: "journal",
            revisions: {
                rep1: {
                    revisions: [{ representation: { kind: "extract-distill", text: "REPLACED TEXT" }, commit: { kind: "legacy-unanchored" }, source: "extract-distill" }],
                    renderFrom: 0,
                },
            },
            unresolvedLegacyOutputBaselines: [],
        }
        const snapshot: CandidateMaterializationSnapshot = { raw, targetCallIds: ["rep1"], state: candidate, ...emptyViews() }
        const table = materializeCandidateActiveTable(snapshot, fp)
        const active = table.get("rep1")!
        assert.equal(active.kind, "journal-body")

        const firstProjection = projectCandidateModelView(messages, table)
        const firstPart = findPart(firstProjection, "M-REP1", "rep1")
        firstPart.state.output = "MUTATED AFTER FIRST PROJECTION"

        // The table's OWN canonicalPart must be untouched by mutating the first projection's
        // output -- true only if "replace" cloned canonicalPart before pushing it, rather than
        // pushing the exact object the table holds.
        if (active.kind === "journal-body") {
            assert.equal((active.canonicalPart as any).state.output, "REPLACED TEXT", "mutating the projection must not reach the table's own canonicalPart")
        }

        // A SECOND, independent projection from the SAME table must not see the first
        // projection's mutation either -- this is the concrete consequence a shared, uncloned
        // canonicalPart reference would cause: two supposedly-independent projections silently
        // entangled through the table.
        const secondProjection = projectCandidateModelView(messages, table)
        const secondPart = findPart(secondProjection, "M-REP1", "rep1")
        assert.equal(secondPart.state.output, "REPLACED TEXT", "a second projection from the same table must not see the first projection's mutation")
    })

    it("removes MULTIPLE non-contiguous messages correctly, preserving survivor order (integration-hardening correction: messagesToRemove was an array with .includes() in the final filter, O(messages\u00b2) worst-case; now a Set, O(messages+parts))", () => {
        const messages = [
            assistantMessage([toolPart("keep1", "bash", "completed", "KEEP1")], "M-KEEP1"),
            assistantMessage([toolPart("rm-a", "edit", "completed")], "M-RM-A"),
            assistantMessage([toolPart("keep2", "bash", "completed", "KEEP2")], "M-KEEP2"),
            assistantMessage([toolPart("rm-b", "edit", "completed")], "M-RM-B"),
            assistantMessage([toolPart("keep3", "bash", "completed", "KEEP3")], "M-KEEP3"),
        ]
        const raw = buildRawMessageIndex(messages)
        const candidate: OutputRepresentationState = {
            outputRepresentationAuthority: "journal",
            revisions: {
                "rm-a": { revisions: [{ representation: { kind: "prune" }, commit: { kind: "legacy-unanchored" }, source: "prune" }], renderFrom: 0 },
                "rm-b": { revisions: [{ representation: { kind: "prune" }, commit: { kind: "legacy-unanchored" }, source: "prune" }], renderFrom: 0 },
            },
            unresolvedLegacyOutputBaselines: [],
        }
        const snapshot: CandidateMaterializationSnapshot = { raw, targetCallIds: ["rm-a", "rm-b"], state: candidate, ...emptyViews() }
        const table = materializeCandidateActiveTable(snapshot, fp)
        assert.equal(table.get("rm-a")!.kind, "journal-part-removed")
        assert.equal(table.get("rm-b")!.kind, "journal-part-removed")
        const rendered = projectCandidateModelView(messages, table)
        assert.deepEqual(rendered.map((m) => m.info.id), ["M-KEEP1", "M-KEEP2", "M-KEEP3"])
        assert.equal(findMessage(rendered, "M-RM-A"), undefined)
        assert.equal(findMessage(rendered, "M-RM-B"), undefined)
    })

    it("compressed-parent: the whole containing message is removed (baseline, single-part message)", () => {
        const messages = [assistantMessage([toolPart("cp0", "bash", "completed", "SHOULD NOT APPEAR")], "M-CP0")]
        const raw = buildRawMessageIndex(messages)
        const snapshot: CandidateMaterializationSnapshot = {
            raw,
            targetCallIds: ["cp0"],
            state: { outputRepresentationAuthority: "journal", revisions: {}, unresolvedLegacyOutputBaselines: [] },
            compressionView: { ...emptyCompressionView(), omittedMessageIds: new Set(["M-CP0"]) },
            withholdingView: emptyWithholdingView(),
            nativeCompactionView: emptyNativeCompactionView(),
        }
        const table = materializeCandidateActiveTable(snapshot, fp)
        assert.equal(table.get("cp0")!.kind, "external-bodyless")
        const rendered = projectCandidateModelView(messages, table)
        assert.equal(findMessage(rendered, "M-CP0"), undefined)
    })

    it("compressed-parent (via compressedParentCallIds, MIXED-PART omitted parent): the WHOLE message is removed even though its parent is NOT itself in omittedMessageIds, and even with a live, differently-dispositioned sibling and a text part present", () => {
        const compressedCall = toolPart("cp2", "bash", "completed", "SHOULD NOT APPEAR")
        const liveSiblingCall = toolPart("cp2-live-sibling", "bash", "completed", "LIVE SIBLING - ALSO SHOULD NOT APPEAR")
        const textPart = { type: "text", text: "some reasoning text" }
        const messages = [assistantMessage([textPart, compressedCall, liveSiblingCall], "M-CP2")]
        const raw = buildRawMessageIndex(messages)
        const snapshot: CandidateMaterializationSnapshot = {
            raw,
            targetCallIds: ["cp2", "cp2-live-sibling"],
            state: { outputRepresentationAuthority: "journal", revisions: {}, unresolvedLegacyOutputBaselines: [] },
            // "M-CP2" itself is NOT in omittedMessageIds -- only cp2's own callID is flagged,
            // proving this is a per-call fact, not necessarily a whole-message-omission fact, yet
            // the disposition still removes the WHOLE message, including a genuinely
            // differently-dispositioned sibling.
            compressionView: { ...emptyCompressionView(), compressedParentCallIds: new Set(["cp2"]) },
            withholdingView: emptyWithholdingView(),
            nativeCompactionView: emptyNativeCompactionView(),
        }
        const table = materializeCandidateActiveTable(snapshot, fp)
        assert.equal(table.get("cp2")!.kind, "external-bodyless")
        assert.equal(table.get("cp2-live-sibling")!.kind, "raw-terminal") // genuinely a DIFFERENT, live disposition
        const rendered = projectCandidateModelView(messages, table)
        assert.equal(findMessage(rendered, "M-CP2"), undefined, "the whole message must be gone, including its live sibling and text parts")
    })

    it("idempotent: re-running the projection on its own (already-filtered) output is a safe no-op for the removed message", () => {
        const messages = [assistantMessage([toolPart("cp3", "bash", "completed")], "M-CP3")]
        const raw = buildRawMessageIndex(messages)
        const snapshot: CandidateMaterializationSnapshot = {
            raw,
            targetCallIds: ["cp3"],
            state: { outputRepresentationAuthority: "journal", revisions: {}, unresolvedLegacyOutputBaselines: [] },
            compressionView: { ...emptyCompressionView(), omittedMessageIds: new Set(["M-CP3"]) },
            withholdingView: emptyWithholdingView(),
            nativeCompactionView: emptyNativeCompactionView(),
        }
        const table = materializeCandidateActiveTable(snapshot, fp)
        const firstPass = projectCandidateModelView(messages, table)
        assert.equal(findMessage(firstPass, "M-CP3"), undefined)
        // Second pass over the ALREADY-filtered output, same table: the message is already
        // absent, so the loop never visits it -- nothing to detect, nothing to remove, no throw.
        const secondPass = projectCandidateModelView(firstPass, table)
        assert.deepEqual(secondPass, firstPass)
    })
})

// ================================================================
// 4b. projectCandidateModelView — identity gate (integration hardening)
// ================================================================

describe("projectCandidateModelView — identity gate (integration hardening)", () => {
    it("POSITIVE: a table entry whose address genuinely matches the current occurrence is applied normally (the gate does not falsely reject a real match)", () => {
        const message = assistantMessage([toolPart("mm-ok", "bash", "completed")], "M-MM-OK")
        const messages = [message]
        const raw = buildRawMessageIndex(messages)
        const identity = resolveTargetIdentity(raw, "mm-ok")
        assert.equal(identity.kind, "present")
        if (identity.kind !== "present") return
        const table: ActiveRepresentationTable = new Map<string, ActiveOutput>([
            [
                "mm-ok",
                {
                    kind: "journal-body",
                    source: "extract-distill",
                    form: "ordinary-completed",
                    address: { callID: "mm-ok", parentMessageId: "M-MM-OK", partId: identity.target.partId },
                    text: "CORRECTLY APPLIED",
                    canonicalPart: {
                        type: "tool",
                        callID: "mm-ok",
                        id: identity.target.partId,
                        tool: "bash",
                        state: { status: "completed", input: {}, output: "CORRECTLY APPLIED" },
                    } as any,
                },
            ],
        ])
        const rendered = projectCandidateModelView(messages, table)
        assert.equal(findPart(rendered, "M-MM-OK", "mm-ok").state.output, "CORRECTLY APPLIED")
    })

    it("MISMATCH NEGATIVE (replace): a table entry whose address disagrees on parentMessageId fails closed rather than replacing the wrong part", () => {
        const messages = [assistantMessage([toolPart("mm1", "bash", "completed")], "M-MM1-ACTUAL")]
        const table: ActiveRepresentationTable = new Map<string, ActiveOutput>([
            [
                "mm1",
                {
                    kind: "journal-body",
                    source: "extract-distill",
                    form: "ordinary-completed",
                    address: { callID: "mm1", parentMessageId: "M-MM1-WRONG", partId: "prt-mm1" }, // WRONG parentMessageId
                    text: "SHOULD NEVER BE APPLIED",
                    canonicalPart: {} as any,
                },
            ],
        ])
        assert.throws(() => projectCandidateModelView(messages, table), ProjectionIdentityMismatchError)
    })

    it("MISMATCH NEGATIVE (replace): a table entry whose address disagrees on partId ALONE (same callID, same parentMessageId) still fails closed", () => {
        const messages = [assistantMessage([toolPart("mm1b", "bash", "completed")], "M-MM1B")]
        const table: ActiveRepresentationTable = new Map<string, ActiveOutput>([
            [
                "mm1b",
                {
                    kind: "journal-body",
                    source: "extract-distill",
                    form: "ordinary-completed",
                    address: { callID: "mm1b", parentMessageId: "M-MM1B", partId: "prt-WRONG" }, // WRONG partId only
                    text: "SHOULD NEVER BE APPLIED",
                    canonicalPart: {} as any,
                },
            ],
        ])
        assert.throws(() => projectCandidateModelView(messages, table), ProjectionIdentityMismatchError)
    })

    it("MISMATCH NEGATIVE (compressed-parent removal): a mismatched address must never authorize removing the wrong message", () => {
        const messages = [assistantMessage([toolPart("mm2", "bash", "completed", "MUST SURVIVE")], "M-MM2-ACTUAL")]
        const table: ActiveRepresentationTable = new Map<string, ActiveOutput>([
            [
                "mm2",
                {
                    kind: "external-bodyless",
                    address: { callID: "mm2", parentMessageId: "M-MM2-WRONG", partId: "prt-mm2" }, // WRONG parentMessageId
                    reason: "compressed-parent",
                },
            ],
        ])
        // A thrown call never returns a projected array at all -- there is no code path here
        // that removes the message first and throws after; the gate runs BEFORE parentCompressed
        // is ever set.
        assert.throws(() => projectCandidateModelView(messages, table), ProjectionIdentityMismatchError)
    })

    it("SAFETY CORRECTION: an ADDRESSLESS compressed-parent claim now fails closed (throws) rather than leaving the occurrence unchanged -- 'leave unchanged' would silently expose the very raw content the table says must be hidden", () => {
        // Reversed from the original design: an absent address is NOT "absence of evidence,
        // therefore harmless to skip" for a MUTATING disposition. For compressed-parent
        // specifically, skipping means the raw, supposedly-compressed-away content stays fully
        // visible in the projection -- exactly the outcome compression exists to prevent. There
        // is no safe default without verification here; only a thrown error is safe, uniformly
        // with a present-but-mismatched address (see the MISMATCH NEGATIVE tests above).
        const messages = [assistantMessage([toolPart("mm-noaddr", "bash", "completed", "MUST NOT BE SILENTLY EXPOSED")], "M-MM-NOADDR")]
        const table: ActiveRepresentationTable = new Map<string, ActiveOutput>([
            ["mm-noaddr", { kind: "external-bodyless", reason: "compressed-parent" }], // no address field at all
        ])
        assert.throws(() => projectCandidateModelView(messages, table), ProjectionIdentityMismatchError)
    })

    it("POSITIVE (compressed-parent removal): a genuinely-addressed compressed-parent claim removes the whole message normally -- the safety correction above does not regress the well-formed case", () => {
        const messages = [assistantMessage([toolPart("mm-addr-ok", "bash", "completed", "SHOULD BE REMOVED")], "M-MM-ADDR-OK")]
        const table: ActiveRepresentationTable = new Map<string, ActiveOutput>([
            [
                "mm-addr-ok",
                {
                    kind: "external-bodyless",
                    address: { callID: "mm-addr-ok", parentMessageId: "M-MM-ADDR-OK", partId: "prt-mm-addr-ok" },
                    reason: "compressed-parent",
                },
            ],
        ])
        const rendered = projectCandidateModelView(messages, table)
        assert.equal(findMessage(rendered, "M-MM-ADDR-OK"), undefined)
    })

    it("preserves absent/no-entry behavior: an occurrence with NO table entry at all is still left byte-identical, untouched by the identity gate", () => {
        const messages = [assistantMessage([toolPart("no-entry", "bash", "completed", "UNTOUCHED BY GATE")], "M-NO-ENTRY")]
        const table: ActiveRepresentationTable = new Map<string, ActiveOutput>() // empty -- no entry for "no-entry"
        const rendered = projectCandidateModelView(messages, table)
        assert.equal(findPart(rendered, "M-NO-ENTRY", "no-entry").state.output, "UNTOUCHED BY GATE")
    })
})

// ================================================================
// 5. modelPartDispositionFor — total, explicitly-named mapping
// ================================================================

describe("modelPartDispositionFor", () => {
    it("INTEGRATION-REVIEW CORRECTION: raw-terminal -> unchanged, NOT replace (aliasing fix)", () => {
        // raw-terminal's canonicalPart is `target.rawPart` itself — an UNCLONED reference into the
        // caller's own RawMessageIndex (buildRawMessageIndex stores messages by reference, never
        // clones). If this resolved to "replace", projectCandidateModelView would splice that
        // exact reference into its own freshly-cloned output array, aliasing the caller's input.
        // "unchanged" is the only disposition that avoids this — see the dedicated alias-mutation
        // control test below, which proves the actual runtime consequence, not just this mapping.
        const raw = buildRawMessageIndex([assistantMessage([toolPart("x", "bash", "completed")], "MX")])
        const target = resolveTargetIdentity(raw, "x")
        assert.equal(target.kind, "present")
        if (target.kind !== "present") return
        const rawTerminal: ActiveOutput = {
            kind: "raw-terminal",
            source: "raw",
            form: "ordinary-completed",
            address: { callID: "x", parentMessageId: "MX", partId: target.target.partId },
            canonicalPart: target.target.rawPart as any,
        }
        assert.equal(modelPartDispositionFor(rawTerminal).kind, "unchanged")
    })

    it("journal-body/journal-prune/legacy-opaque-* -> replace with canonicalPart (these carry no aliasing risk: each canonicalPart is independently constructed via withOutput/withScrubbedQuestions/withScrubbedErrorInputs, which internally structuredClone)", () => {
        const addr = { callID: "y", parentMessageId: "MY", partId: "prt-y" }
        const cases: ActiveOutput[] = [
            { kind: "journal-body", source: "extract-distill", form: "ordinary-completed", address: addr, text: "t", canonicalPart: {} as any },
            { kind: "journal-prune", source: "prune", address: addr, representation: { kind: "ordinary-stub", form: "ordinary-completed", text: "t" }, canonicalPart: {} as any },
            { kind: "legacy-opaque-edit-write", address: addr, form: "edit", text: "t", canonicalPart: {} as any },
            { kind: "legacy-opaque-question", address: addr, form: "question", text: "t", questionInput: "scrubbed", canonicalPart: {} as any },
        ]
        for (const active of cases) {
            const disposition = modelPartDispositionFor(active)
            assert.equal(disposition.kind, "replace", `expected replace for ${active.kind}`)
            if (disposition.kind === "replace") assert.equal(disposition.canonicalPart, (active as any).canonicalPart)
        }
    })

    it("external-bodyless DISCRIMINATES on reason: compressed-parent -> remove-parent-message; the other three -> leave-for-presentation", () => {
        assert.equal(modelPartDispositionFor({ kind: "external-bodyless", reason: "compressed-parent" }).kind, "remove-parent-message")
        for (const reason of ["overflow-withheld", "storage-only", "native-compacted"] as const) {
            const disposition = modelPartDispositionFor({ kind: "external-bodyless", reason })
            assert.equal(disposition.kind, "leave-for-presentation", `expected leave-for-presentation for reason=${reason}`)
            assert.notEqual(disposition.kind, "unchanged")
        }
    })

    it("nonterminal/absent -> unchanged", () => {
        assert.equal(modelPartDispositionFor({ kind: "absent", callID: "a", reason: "missing-target" }).kind, "unchanged")
        assert.equal(
            modelPartDispositionFor({ kind: "nonterminal", address: { callID: "a", parentMessageId: "m", partId: "p" }, status: "pending" }).kind,
            "unchanged",
        )
    })

    it("journal-part-removed -> remove-part", () => {
        assert.equal(
            modelPartDispositionFor({ kind: "journal-part-removed", source: "prune", address: { callID: "a", parentMessageId: "m", partId: "p" }, form: "edit-completed" }).kind,
            "remove-part",
        )
    })
})

// ================================================================
// 6. Named consumer projections
// ================================================================

describe("activeManagedCallIds", () => {
    it("includes managed kinds, excludes raw/nonterminal/absent/external-bodyless", () => {
        const table: ActiveRepresentationTable = new Map<string, ActiveOutput>([
            ["managed1", { kind: "journal-prune", source: "prune", address: { callID: "managed1", parentMessageId: "m", partId: "p" }, representation: { kind: "ordinary-stub", form: "ordinary-completed", text: "x" }, canonicalPart: {} as any }],
            ["managed2", { kind: "journal-body", source: "extract-distill", form: "ordinary-completed", address: { callID: "managed2", parentMessageId: "m", partId: "p" }, text: "x", canonicalPart: {} as any }],
            ["unmanaged1", { kind: "raw-terminal", source: "raw", form: "ordinary-completed", address: { callID: "unmanaged1", parentMessageId: "m", partId: "p" }, canonicalPart: {} as any }],
            ["bodyless1", { kind: "external-bodyless", reason: "storage-only" }],
            ["nonterm1", { kind: "nonterminal", address: { callID: "nonterm1", parentMessageId: "m", partId: "p" }, status: "running" }],
        ])
        const result = activeManagedCallIds(table)
        assert.deepEqual([...result].sort(), ["managed1", "managed2"])
    })
})

describe("candidateOverflowRecoverable", () => {
    it("dead history returns raw and recoverable; absent targets remain excluded", () => {
        const state: OutputRepresentationState = {
            outputRepresentationAuthority: "journal",
            revisions: {
                everManaged: { revisions: [{ representation: { kind: "prune" }, commit: { kind: "legacy-message", messageId: "GONE" }, source: "prune" }], renderFrom: 0 },
            },
            unresolvedLegacyOutputBaselines: [],
        }
        const raw = buildRawMessageIndex([assistantMessage([toolPart("everManaged", "bash", "completed")])])
        const active = materializeActiveOutputFromCandidateStream({
            identity: resolveTargetIdentity(raw, "everManaged"),
            stream: state.revisions.everManaged,
            snapshot: { raw, ...emptyViews() },
            fingerprintOrderedPartIds: fp,
        })
        assert.equal(active.kind, "raw-terminal")
        assert.equal(candidateOverflowRecoverable(active), true)
        assert.equal(candidateOverflowRecoverable({ kind: "absent", callID: "missing", reason: "missing-target" }), false)
    })
})

describe("candidateValuationText", () => {
    it("reuses getCanonicalBody verbatim (same value, not a re-derivation)", () => {
        const active: ActiveOutput = {
            kind: "journal-body",
            source: "extract-distill",
            form: "ordinary-completed",
            address: { callID: "v1", parentMessageId: "m", partId: "p" },
            text: "VALUATION TEXT",
            canonicalPart: {} as any,
        }
        assert.equal(candidateValuationText(active), getCanonicalBody(active))
        assert.equal(candidateValuationText(active), "VALUATION TEXT")
    })

    it("null for a bodyless/removed occurrence, never raw host bytes", () => {
        assert.equal(candidateValuationText({ kind: "external-bodyless", reason: "compressed-parent" }), null)
        assert.equal(
            candidateValuationText({ kind: "journal-part-removed", source: "prune", address: { callID: "a", parentMessageId: "m", partId: "p" }, form: "edit-completed" }),
            null,
        )
    })
})

// ================================================================
// 7. Lane 6 retires candidate inertness: all authority consumers must join the source graph.
// ================================================================

const testsDir = path.dirname(fileURLToPath(import.meta.url))
const libDir = path.resolve(testsDir, "..", "lib")
const candidateOnlyModules = new Set(["output-authority-candidate-render.ts", "output-authority-candidate-graph.ts", "output-authority-graph-fork.ts", "output-authority-historical-v6.ts", "output-authority-historical-migration-candidate.ts", "output-authority-transaction-candidate.ts"]
    .map((name) => path.resolve(libDir, "state", name)))

function walkTsFiles(dir: string): string[] {
    const out: string[] = []
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
            out.push(...walkTsFiles(full))
        } else if (entry.isFile() && entry.name.endsWith(".ts")) {
            out.push(full)
        }
    }
    return out
}

/**
 * Matches only a genuine ESM import/re-export/dynamic-import/require specifier pointing at this
 * module — `from "...output-authority-candidate-render(.js)?"`, `import("...")`, or
 * `require("...")` — never a bare prose mention of the module's name/path inside a doc comment
 * (e.g. `renderActiveOutputForTarget`'s own doc comment in `active-representation.ts`, which
 * explains where the candidate-domain caller lives without importing it). A crude substring scan
 * would flag that explanatory prose as a false-positive live import.
 */
const CANDIDATE_RENDER_IMPORT_PATTERN =
    /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["'][^"']*output-authority-candidate-render(?:\.js)?["']/

describe("static gate — Lane 6 source authority completeness", () => {
    it("every required authority consumer imports the canonical graph closure", () => {
        const offenders: string[] = []
        const closedIsland = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["'][^"']*(?:output-authority-(?:candidate-render|candidate-graph|graph-fork|historical-v6|historical-migration-candidate|transaction-candidate)|compression-projection)(?:\.js)?["']/
        for (const file of walkTsFiles(libDir)) {
            if (candidateOnlyModules.has(path.resolve(file))) continue
            const text = fs.readFileSync(file, "utf8")
            if (closedIsland.test(text)) offenders.push(file)
        }
        assert.ok(closedIsland.test('import { x } from "./output-authority-graph-fork"'))
        assert.ok(closedIsland.test('import { x } from "./output-authority-historical-migration-candidate"'))
        assert.ok(closedIsland.test('import { x } from "./output-authority-transaction-candidate"'))
        assert.ok(closedIsland.test('import { x } from "./compression-projection"'))
        assert.ok(!closedIsland.test('import { x } from "./compression-projection-lookalike"'))
        assert.ok(!closedIsland.test('a prose output-authority-graph-fork.ts reference'))
        // Required consumers, NOT an expanded importer allowlist: additional legitimate
        // readers are permitted, but losing any of these cutover edges is a regression.
        // CP074 §2.13 retired v1 fork custody; native whole-unit/lifecycle tests cover its replacement.
        const required = ["commands/context.ts", "commands/stats.ts", "commands/sweep.ts",
            "messages/apply-management.ts", "messages/journal-reconciliation.ts", "messages/overflow-protection.ts",
            "messages/target-classification.ts", "state/bind.ts", "state/compress-journal.ts",
            "state/persistence.ts", "state/staged-queue.ts", "state/state.ts", "state/types.ts", "token-utils.ts"]
        const consumers = new Set(offenders.map((file) => path.relative(libDir, file).replaceAll("\\", "/")))
        const missing = (population: Set<string>) => required.filter((name) => !population.has(name))
        assert.deepEqual(missing(consumers), [])
        const broken = new Set(consumers)
        broken.delete("messages/apply-management.ts")
        assert.deepEqual(missing(broken), ["messages/apply-management.ts"], "missing-edge negative control")
        const lostProjection = new Set(consumers)
        lostProjection.delete("state/compress-journal.ts")
        assert.deepEqual(missing(lostProjection), ["state/compress-journal.ts"], "moved projection edge remains required")
    })

    it("sanity: the import-pattern gate actually discriminates (positive control)", () => {
        assert.ok(CANDIDATE_RENDER_IMPORT_PATTERN.test('import { x } from "../state/output-authority-candidate-render"'))
        assert.ok(CANDIDATE_RENDER_IMPORT_PATTERN.test('import { x } from "../state/output-authority-candidate-render.js"'))
        assert.ok(
            !CANDIDATE_RENDER_IMPORT_PATTERN.test(
                "the candidate stream path (`../state/output-authority-candidate-render.ts#selectCandidateActiveRevision`)",
            ),
            "a doc-comment prose mention must NOT be flagged as a live import",
        )
    })

    it("apply-management uses canonical materialization instead of the retired flat mutators", () => {
        const text = fs.readFileSync(path.resolve(libDir, "messages", "apply-management.ts"), "utf8")
        for (const name of [
            "removeManagedFullTools",
            "applyExtractDistillReplacements",
            "removeManagedToolOutputs",
            "removeManagedToolInputs",
            "removeManagedToolErrors",
        ]) {
            const executable = new RegExp(`\\b${name}\\s*\\(`)
            assert.match(`${name}(state)`, executable)
            assert.doesNotMatch(`the retired \`${name}\` mutator`, executable)
            assert.doesNotMatch(text, executable, `retired flat mutator ${name} cannot regain authority`)
        }
        assert.match(text, CANDIDATE_RENDER_IMPORT_PATTERN)
        assert.match(text, /materializeCandidateActiveTable\(/)
        assert.match(text, /projectCandidateModelView\(/)
    })

    it("active-representation.ts's live exports are unchanged: materializeActiveOutput/materializeActiveTable keep their signatures", () => {
        const message = assistantMessage([toolPart("sig1", "bash", "completed")], "M-SIG")
        const raw = buildRawMessageIndex([message])
        // Byte-identical call shape to the pre-Lane-5 signature — if this ever fails to compile,
        // the "keep their current live signatures" requirement has been violated.
        const active = materializeActiveOutput({
            identity: resolveTargetIdentity(raw, "sig1"),
            journal: undefined,
            snapshot: { raw, ...emptyViews() },
            fingerprintOrderedPartIds: fp,
        })
        assert.equal(active.kind, "raw-terminal")
    })
})

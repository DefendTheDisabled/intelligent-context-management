import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    COMMIT_BOUNDARY_UNRESOLVED,
    bindPreparedQueue,
    buildCompileAddressView,
    noteCommitDegraded,
    stagedTargetCallIds,
    toolCallBoundaryFromKey,
} from "../lib/state/bind.js"
import { prepareStagedQueue, stageOperation } from "../lib/state/staged-queue.js"
import { createSessionState } from "../lib/state/state.js"
import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import type {
    AuthoredMutationKey,
    StagedOperation,
    StagedOperationDraft,
    WithParts,
} from "../lib/state/types.js"

/**
 * Direct exercise of `bind.ts`'s five support exports.
 *
 * These are on CP-038's commit path and were reachable only THROUGH `bindCommitCandidate`
 * and `recomposeStagedPlan` in the existing suites. Indirect execution is not the same
 * evidence: a caller that happens to pass one shape never discriminates the branch the
 * function exists for, and a defect in an unexercised branch survives a green run. Each
 * case below therefore pairs the property with the observation that would fail if the
 * branch were wrong — the union that must NOT sweep message IDs, the absent entry that
 * stops a preserve claiming an outside parent, the state channel that must survive a
 * missing logger, and the compile failure that must degrade rather than throw.
 */

const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {} }

const COUNT = (bytes: string): number => Math.ceil(bytes.length / 4)

function key(messageOrdinal: number, partIndex: number, suffix: string): AuthoredMutationKey {
    return {
        messageOrdinal,
        messageCreatedAt: 1_000 + messageOrdinal,
        messageId: `m${messageOrdinal}`,
        partIndex,
        partId: `prt_${suffix}`,
        callId: `call_${suffix}`,
    }
}

function toolPart(callID: string, id = `p_${callID}`) {
    return { type: "tool", id, tool: "read", callID, state: { status: "completed", output: "x" } }
}

function message(id: string, created: number, parts: any[], role = "assistant"): WithParts {
    return { info: { id, role, time: { created } }, parts } as unknown as WithParts
}

/** Four messages: m0 … m3, each carrying one tool call, in chronological order. */
function baseMessages(): WithParts[] {
    return [
        message("m0", 100, [toolPart("c0")]),
        message("m1", 200, [toolPart("c1")]),
        message("m2", 300, [toolPart("c2")]),
        message("m3", 400, [toolPart("c3")]),
    ]
}

const currency: any = {
    ordinaryCounterId: "provider-usage",
    reading: { messageId: "m1", stepFinishPartId: "sf1", timeCreated: 200 },
    overflowCounterId: "overflow-o200k",
    provider: "openai",
    model: "gpt-5.5",
    tokenizer: "o200k",
}

const COMMIT: any = {
    kind: "tool-call",
    messageId: "m3",
    partId: "prt_exec",
    callId: "call_exec",
}

/**
 * A compress draft that compiles. Mirrors `bind-commit.test.ts`'s fixture so the valid case
 * here is one the commit suite already proves compilable — the variable under test is
 * `bindPreparedQueue`'s own wiring, not draft validity.
 */
function compressDraft(over: Record<string, unknown> = {}): StagedOperationDraft {
    return {
        tool: "compress",
        plannedDelta: 900,
        origins: new Map(),
        authoredKey: key(3, 0, "cmp"),
        anchorMessageId: "m2",
        expandedSummary: "SUMMARY BODY",
        consumedBlockIds: [],
        manageableToolIds: [],
        manageableMessageIds: ["m0", "m1"],
        preserveCallIds: [],
        newSummaryTokens: 50,
        liveRemoved: 950,
        ...over,
    } as unknown as StagedOperationDraft
}

// ---------------------------------------------------------------------------

describe("stagedTargetCallIds", () => {
    it("unions call IDs across all three op shapes and dedupes", () => {
        const ops = [
            { seq: 1, tool: "prune", plannedDelta: 10, origins: new Map(), callIDs: ["c0", "c1"] },
            {
                seq: 2,
                tool: "extract-distill",
                plannedDelta: 10,
                origins: new Map(),
                callID: "c2",
                replacementText: "r",
                originalTokens: 10,
                replacementTokens: 4,
            },
            {
                seq: 3,
                tool: "compress",
                plannedDelta: 10,
                origins: new Map(),
                anchorMessageId: "m2",
                expandedSummary: "s",
                consumedBlockIds: [],
                manageableToolIds: ["c3"],
                manageableMessageIds: ["m0", "m1"],
                // c0 is already contributed by the prune op above.
                preserveCallIds: ["c0"],
                newSummaryTokens: 5,
                liveRemoved: 1,
            },
        ] as unknown as StagedOperation[]

        const ids = stagedTargetCallIds(ops)
        assert.deepEqual([...ids].sort(), ["c0", "c1", "c2", "c3"], "union across all three shapes")
        assert.equal(ids.length, 4, "a call ID contributed by two ops appears once")
    })

    it("does not sweep a compress op's message IDs into the call-ID union", () => {
        // The discriminating control. `manageableMessageIds` sits beside `manageableToolIds`
        // on the same op; a projection that reached for the wrong field, or for both, would
        // still return a plausible non-empty array and still pass the test above. The address
        // view is built from this output, so a message ID arriving here would be resolved as
        // a call ID and land as a spurious `absent` entry.
        const ops = [
            {
                seq: 1,
                tool: "compress",
                plannedDelta: 10,
                origins: new Map(),
                anchorMessageId: "m2",
                expandedSummary: "s",
                consumedBlockIds: [],
                manageableToolIds: [],
                manageableMessageIds: ["m0", "m1"],
                preserveCallIds: [],
                newSummaryTokens: 5,
                liveRemoved: 1,
            },
        ] as unknown as StagedOperation[]

        assert.deepEqual(stagedTargetCallIds(ops), [], "message IDs are not call IDs")
    })
})

describe("toolCallBoundaryFromKey", () => {
    it("projects the authored key's own identity, field for field", () => {
        // deepEqual rather than field spot-checks: it also pins that the boundary carries
        // ONLY identity. `messageOrdinal`/`partIndex` are position, and CB-3's boundary is
        // matched against raw by identity — leaking position in would make the boundary
        // compare unequal after any reordering that left the part itself intact.
        assert.deepEqual(toolCallBoundaryFromKey(key(3, 2, "exec")), {
            kind: "tool-call",
            messageId: "m3",
            partId: "prt_exec",
            callId: "call_exec",
        })
    })

    it("keeps two keys that differ only by part distinct", () => {
        const a = toolCallBoundaryFromKey(key(3, 0, "one"))
        const b = toolCallBoundaryFromKey(key(3, 0, "two"))
        assert.notDeepEqual(a, b, "the boundary must not collapse distinct authoring parts")
    })
})

describe("noteCommitDegraded", () => {
    it("fires both channels from one call", () => {
        const warnings: Array<{ message: string; payload: any }> = []
        const logger: any = {
            info() {},
            debug() {},
            error() {},
            warn(message: string, payload: any) {
                warnings.push({ message, payload })
            },
        }
        const state = createSessionState()
        assert.equal(state.pendingDegradeWarnings, 0, "fixture precondition")

        noteCommitDegraded(state, logger, {
            path: "execute-management",
            reason: "boundary could not be resolved",
        })

        assert.equal(state.pendingDegradeWarnings, 1, "state channel")
        assert.equal(warnings.length, 1, "log channel")
        assert.equal(warnings[0].message, COMMIT_BOUNDARY_UNRESOLVED, "single-homed signature")
        assert.equal(warnings[0].payload.disposition, "applied-without-records")
        assert.equal(warnings[0].payload.path, "execute-management")
        assert.equal(warnings[0].payload.reason, "boundary could not be resolved")
    })

    it("increments the state channel even with no logger", () => {
        // The control for "a site cannot take half of the observability by accident": the
        // operator-facing count must not depend on a logger being supplied.
        const state = createSessionState()
        noteCommitDegraded(state, undefined, {
            path: "overflow-preflight",
            reason: "no logger present",
        })
        assert.equal(state.pendingDegradeWarnings, 1)
    })

    it("counts per event, leaving the collapse to the step drain", () => {
        const state = createSessionState()
        noteCommitDegraded(state, noopLogger, { path: "execute-management", reason: "one" })
        noteCommitDegraded(state, noopLogger, { path: "overflow-preflight", reason: "two" })
        assert.equal(state.pendingDegradeWarnings, 2, "two events, two increments")
    })
})

describe("buildCompileAddressView", () => {
    it("addresses a resolvable target and marks an unknown call ID absent", () => {
        const raw = buildRawMessageIndex(baseMessages())
        const view = buildCompileAddressView(raw, ["c1", "not-a-real-call"])

        const resolved: any = view.get("c1")
        assert.equal(resolved.kind, "raw-terminal")
        assert.equal(resolved.address.callID, "c1")
        assert.equal(resolved.address.parentMessageId, "m1", "the real parent, from raw")
        assert.equal(resolved.address.partId, "p_c1")

        // The absent branch is the one the compiler's `parentOf` reads as "no parent", and it
        // is what stops a preserve entry claiming a parent outside the selected set. A view
        // that omitted the key entirely, or invented an address, would break that guarantee
        // while still satisfying the resolvable case above.
        const absent: any = view.get("not-a-real-call")
        assert.equal(absent.kind, "absent")
        assert.equal(absent.callID, "not-a-real-call")
        assert.ok(absent.reason, "absence carries its reason")
    })

    it("dedupes a repeated call ID", () => {
        const raw = buildRawMessageIndex(baseMessages())
        const view = buildCompileAddressView(raw, ["c1", "c1", "c2"])
        assert.equal(view.size, 2)
    })
})

describe("bindPreparedQueue", () => {
    function prepared(state: any, messages: WithParts[]) {
        return prepareStagedQueue(state, messages, noopLogger)
    }

    it("returns null for an empty queue without raising a degrade", () => {
        const state = createSessionState()
        const messages = baseMessages()
        const bound = bindPreparedQueue({
            state,
            messages,
            prepared: prepared(state, messages),
            currency,
            commitBoundary: COMMIT,
            countSummaryTokens: COUNT,
            path: "execute-management",
            logger: noopLogger,
        })

        assert.equal(bound, null)
        assert.equal(
            state.pendingDegradeWarnings,
            0,
            "an empty queue is not a degraded commit — nothing was lost",
        )
    })

    it("binds a valid queue and raises no degrade", () => {
        const state = createSessionState()
        const messages = baseMessages()
        stageOperation(state, compressDraft())

        const bound = bindPreparedQueue({
            state,
            messages,
            prepared: prepared(state, messages),
            currency,
            commitBoundary: COMMIT,
            countSummaryTokens: COUNT,
            path: "execute-management",
            logger: noopLogger,
        })

        assert.notEqual(bound, null, "a compilable queue binds")
        assert.equal(state.pendingDegradeWarnings, 0, "no false degrade on the success path")
    })

    it("degrades through the single-homed signature when the queue does not compile (F-7)", () => {
        // Strain-1: `authoredKey` is optional at the intent and REQUIRED at bind, so a draft
        // staged without one compiles invalid. This is the SECOND degrade entrance; it
        // formerly logged a hand-written string, so an audit keyed to the constant missed it.
        const warnings: Array<{ message: string; payload: any }> = []
        const logger: any = {
            info() {},
            debug() {},
            error() {},
            warn(message: string, payload: any) {
                warnings.push({ message, payload })
            },
        }
        const state = createSessionState()
        const messages = baseMessages()
        stageOperation(state, compressDraft({ authoredKey: undefined }))

        const bound = bindPreparedQueue({
            state,
            messages,
            prepared: prepared(state, messages),
            currency,
            commitBoundary: COMMIT,
            countSummaryTokens: COUNT,
            path: "overflow-preflight",
            logger,
        })

        assert.equal(bound, null, "an uncompilable queue does not bind")
        assert.equal(state.pendingDegradeWarnings, 1, "the degrade is counted, not thrown")
        const degrade = warnings.find((w) => w.message === COMMIT_BOUNDARY_UNRESOLVED)
        assert.ok(degrade, "reports through the single-homed constant")
        assert.equal(degrade!.payload.path, "overflow-preflight", "the binding path travels")
        assert.match(degrade!.payload.reason, /did not compile/)
    })

    it("takes its reading from the step's bound effects rather than a fresh scan", () => {
        // Both paths must bind. `null` is a legitimate value — it makes the plan's projection
        // base `current-active-view`, the type-level statement that no provider reading
        // anchors this commit — so the absent case is a real contract, not a degenerate one.
        //
        // BUT "both bind" is not what this test is named for, and asserting only that is what
        // the delta re-audit caught: an implementation that ignored the bound reading entirely
        // would produce a non-null candidate on both branches and pass. The discriminating
        // output is `overflowEffects.projectionBase`, which is exactly where the reading goes,
        // so both branches assert THAT — including the reading's identity, which can only have
        // come from `state.overflowBoundEffects`.
        const withReading = createSessionState()
        const messages = baseMessages()
        ;(withReading as any).overflowBoundEffects = { reading: currency.reading, growthCharge: 0 }
        stageOperation(withReading, compressDraft())
        const boundWithReading: any = bindPreparedQueue({
            state: withReading,
            messages,
            prepared: prepared(withReading, messages),
            currency,
            commitBoundary: COMMIT,
            countSummaryTokens: COUNT,
            path: "execute-management",
            logger: noopLogger,
        })
        assert.notEqual(boundWithReading, null)
        assert.equal(boundWithReading.overflowEffects.projectionBase.kind, "provider-reading")
        assert.deepEqual(
            boundWithReading.overflowEffects.projectionBase.reading,
            currency.reading,
            "the bound reading's identity travels into the plan, unaltered",
        )

        // `createSessionState` seeds a fresh `overflowBoundEffects` literal, so the object is
        // always PRESENT and it is the `reading` FIELD that is absent on an unanchored step.
        // That makes `state.overflowBoundEffects?.reading ?? null` a live branch rather than a
        // defensive one, and this the shape production actually reaches.
        const withoutReading = createSessionState()
        assert.equal(
            (withoutReading as any).overflowBoundEffects.reading,
            undefined,
            "fixture precondition: bound effects exist this step, but carry no reading",
        )
        stageOperation(withoutReading, compressDraft())
        const boundWithout: any = bindPreparedQueue({
            state: withoutReading,
            messages,
            prepared: prepared(withoutReading, messages),
            currency,
            commitBoundary: COMMIT,
            countSummaryTokens: COUNT,
            path: "execute-management",
            logger: noopLogger,
        })
        assert.notEqual(boundWithout, null, "an unanchored commit still binds")
        // The contrast that makes the pair a test: same inputs but for the bound reading, and
        // the plan's base changes kind. This is the assertion an implementation that ignored
        // `overflowBoundEffects` could not satisfy.
        assert.equal(
            boundWithout.overflowEffects.projectionBase.kind,
            "current-active-view",
            "with no reading bound, the plan is not anchored to one",
        )
        assert.equal(boundWithout.overflowEffects.projectionBase.reading, undefined)
    })
})

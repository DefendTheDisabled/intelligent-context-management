import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import {
    asyncRegionKey,
    asyncRegionTargetFor,
    classifyAsyncCallbacks,
    isAsyncCallbackRegionTag,
} from "../lib/messages/async-task-return.js"
import {
    buildAsyncRegionContext,
    materializeRegionRef,
} from "../lib/messages/target-classification.js"
import {
    bindCommitCandidate,
    regionEvidenceResolver,
    UnboundDraftError,
} from "../lib/state/bind.js"
import { computeBoundFingerprint } from "../lib/state/fingerprints.js"
import {
    installStagedQueue,
    prepareStagedQueue,
    regionRevisionDraftsFor,
    UnmintableRegionTargetError,
} from "../lib/state/staged-queue.js"
import { createSessionState } from "../lib/state/state.js"
import type {
    AuthoredMutationKey,
    BoundaryFreeRegionRevisionDraft,
    CommitBoundary,
    SessionState,
    StagedOperation,
    StagedRegionTarget,
    UnboundComposedQueuePlan,
} from "../lib/state/types.js"
import type { AsyncRegionTarget } from "../lib/messages/async-task-return.js"

/**
 * CP-040 lane B3 — the region commit path: draft, bind, fingerprint, install, and the journal
 * the materializer reads back.
 *
 * WHAT THIS FILE REACHES, AND THE ONE THING IT CANNOT, stated up front because the gap is a
 * lane boundary rather than an oversight.
 *
 * REACHABLE: `regionRevisionDraftsFor`; bind's authored ordering, shared commit boundary,
 * evidence re-derivation and three fail-closed arms; the bound fingerprint's sensitivity to both
 * new payload collections; `installBoundCommit`'s append/upsert and its immutability; and the
 * end-to-end property that a committed revision changes what `materializeRegionRef` reports.
 *
 * WAS NOT REACHABLE AT B3, AND NOW IS — corrected 2026-08-27, because both paragraphs below
 * described the build as it stood mid-lane and read as current. `compileQueue` no longer refuses
 * a staged region intent: **B5c** opened that arm (`regionRevisionDraftsFor`), so
 * `bindPreparedQueue`'s region path no longer degrades to `null`, and `beforeTokensOf` /
 * `afterTokensOf` now do surface through a valid compiled plan's `ordinaryPerIntent`. The
 * end-to-end proof through the real tool and the real queue lives in
 * `async-region-canonical-write.test.ts`.
 *
 * WHAT THE CASES BELOW STILL DO, unchanged and still worth their place: they drive
 * `bindCommitCandidate` DIRECTLY, with a resolver built by the REAL exported
 * `regionEvidenceResolver`. Driving bind directly is what isolates its authored ordering, shared
 * commit boundary, evidence re-derivation and fail-closed arms from the compiler's behaviour, so
 * these remain the discriminating tests for bind itself rather than a workaround for a closed
 * gate.
 */

/* ------------------------------------------------------------------------------------------ *
 * Fixtures — real captured envelopes, real keys, real classification
 * ------------------------------------------------------------------------------------------ */

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURE = JSON.parse(
    readFileSync(join(HERE, "fixtures", "opencode-task-return-envelopes.json"), "utf8"),
)
const CHILD: string = FIXTURE.childSessionId
const PARENT = "ses_parent00000000000000000000000000"

const bytes = (name: string): string => {
    const found = FIXTURE.cases.find((c: any) => c.name === name)
    assert.ok(found, `fixture case "${name}" is missing - regenerate the capture`)
    return found.text
}

/**
 * `completed.evidence_line`, NOT `completed.plain`, and the choice is load-bearing.
 * `completed.plain`'s interior is 121 bytes — SHORTER than the 48-char removal stub — so a prune
 * on it GROWS the part and it silently exercises the degenerate case for anything
 * boundary-related. This one carries the `task_evidence=` line §3.2 puts inside the region, which
 * is what a real terminal callback looks like.
 */
const CALLBACK_TEXT = bytes("completed.evidence_line")

let seq = 0
const nextPartId = () => `prt_region${String(++seq).padStart(20, "0")}`

const callbackMessage = (text: string): any => ({
    info: {
        id: `msg_callback${String(++seq).padStart(18, "0")}`,
        role: "user",
        sessionID: PARENT,
        time: { created: 1_756_000_100_000 },
    },
    parts: [{ id: nextPartId(), type: "text", synthetic: true, text }],
})

const taskStartMessage = (): any => ({
    info: {
        id: `msg_assistant${String(++seq).padStart(17, "0")}`,
        role: "assistant",
        sessionID: PARENT,
        time: { created: 1_756_000_050_000 },
    },
    parts: [
        { id: nextPartId(), type: "step-start" },
        {
            id: nextPartId(),
            type: "tool",
            tool: "task",
            callID: `toolu_start${++seq}`,
            state: {
                status: "completed",
                input: { description: "run the analysis" },
                metadata: {
                    background: true,
                    sessionId: CHILD,
                    jobId: CHILD,
                    parentSessionId: PARENT,
                },
                output: bytes("running.started"),
            },
        },
    ],
})

const humanMessage = (text: string): any => ({
    info: {
        id: `msg_human${String(++seq).padStart(21, "0")}`,
        role: "user",
        sessionID: PARENT,
        time: { created: 1 },
    },
    parts: [{ id: nextPartId(), type: "text", text }],
})

/** instruction, task start, callback — the standard shape a real async episode produces. */
const episode = (callbackText: string = CALLBACK_TEXT) => {
    const messages = [humanMessage("THE ACTUAL INSTRUCTION"), taskStartMessage(), callbackMessage(callbackText)]
    const raw = buildRawMessageIndex(messages)
    const callback = messages[2]
    const target: AsyncRegionTarget = {
        kind: "async-task-return-region",
        parentMessageId: callback.info.id,
        partId: callback.parts[0].id,
        region: "task_result",
    }
    return {
        messages,
        raw,
        classifications: classifyAsyncCallbacks(messages),
        target,
        key: asyncRegionKey(target),
        startMessageId: messages[1].info.id,
        startPartId: messages[1].parts[1].id,
        startCallId: messages[1].parts[1].callID,
        /** The REAL production closure, not a reconstruction of it. */
        resolveRegionEvidence: regionEvidenceResolver(messages, raw),
    }
}

type Episode = ReturnType<typeof episode>

const authoredKey = (e: Episode, partIndex = 1): AuthoredMutationKey => ({
    messageOrdinal: 1,
    messageCreatedAt: 1_756_000_050_000,
    messageId: e.startMessageId,
    partIndex,
    partId: e.startPartId,
    callId: e.startCallId,
})

const toolCallBoundary = (e: Episode): CommitBoundary => ({
    kind: "tool-call",
    messageId: e.startMessageId,
    partId: e.startPartId,
    callId: e.startCallId,
})

/** Built through the REAL `asyncRegionKey`, never a hand-written string (B2's rule). */
const stagedTarget = (t: AsyncRegionTarget, before = 400, after = 60): StagedRegionTarget => ({
    regionKey: asyncRegionKey(t),
    parentMessageId: t.parentMessageId,
    partId: t.partId,
    region: t.region,
    ref: `msg0002-${t.region}`,
    beforeTokens: before,
    afterTokens: after,
})

const regionPruneOp = (e: Episode, targets: StagedRegionTarget[], seqNo = 1): StagedOperation =>
    ({
        seq: seqNo,
        tool: "prune",
        plannedDelta: targets.reduce((n, t) => n + (t.beforeTokens - t.afterTokens), 0),
        origins: new Map(),
        authoredKey: authoredKey(e, seqNo),
        regions: targets,
    }) as unknown as StagedOperation

const regionDistillOp = (
    e: Episode,
    target: StagedRegionTarget,
    replacementText = "REFINED",
    seqNo = 1,
): StagedOperation =>
    ({
        seq: seqNo,
        tool: "extract-distill",
        plannedDelta: target.beforeTokens - target.afterTokens,
        origins: new Map(),
        authoredKey: authoredKey(e, seqNo),
        region: target,
        replacementText,
    }) as unknown as StagedOperation

/**
 * A plan carrying only region drafts. Compress/removal/output collections are genuinely empty
 * for these batches, so the loops that consume them are no-ops rather than stubbed.
 */
const planWith = (drafts: BoundaryFreeRegionRevisionDraft[]): UnboundComposedQueuePlan =>
    ({
        intents: [],
        ordinaryEffects: {
            counterId: "c",
            counterEpoch: "legacy-region-fixture",
            reading: { messageId: "m", createdAt: 1, input: 1, output: 1 },
            finalSignedDelta: 340,
            baselineDelta: 340,
            nonnegativeManagedCredit: 340,
            perIntent: {},
        },
        overflowEffects: {
            counterId: "o",
            provider: "p",
            model: "m",
            tokenizer: "t",
            projectionBase: { kind: "current-active-view" },
            preReadingDelta: 0,
            postReadingDelta: 340,
            conservativeGrowthCharge: 0,
            provenRemovalCredit: 340,
            perIntent: {},
        },
        legacyPathEffects: {
            counterId: "legacy-test",
            representation: "staged-placeholder",
            finalSignedDelta: 340,
            nonnegativeManagedCredit: 340,
            perIntent: {},
        },
        displaySummaries: [],
        commitDraft: {
            outputRevisionDrafts: [],
            compressBlockDrafts: [],
            blockRemovalDrafts: [],
            regionRevisionDrafts: drafts,
        },
    }) as unknown as UnboundComposedQueuePlan

const preparedFor = (ops: StagedOperation[]): any => ({
    effectiveOps: ops,
    candidate: {
        perOpSummaries: [],
        compressSummaries: [],
        nextCompressBlockId: 1,
        removalBlockIdBySeq: new Map(),
        // Gate C B2a — bind seals the staged-placeholder aggregates this candidate would
        // apply, and canonical serialization rejects `undefined` rather than encoding a hole.
        // A region-only batch genuinely applies zero body delta, so these are the values
        // `prepareApplicationCandidate` really emits for it — not padding to satisfy a hash.
        totalDelta: 0,
        preAnchorDelta: 0,
        postAnchorDelta: 0,
        legacyTotalDelta: 0,
        legacyPreAnchorDelta: 0,
        legacyPostAnchorDelta: 0,
        creditedTokens: 0,
    },
})

const bindWith = (
    e: Episode,
    ops: StagedOperation[],
    drafts: BoundaryFreeRegionRevisionDraft[],
    over: {
        commitBoundary?: CommitBoundary
        resolveRegionEvidence?: (t: AsyncRegionTarget) => any
        state?: SessionState
    } = {},
) =>
    bindCommitCandidate({
        state: over.state ?? createSessionState(),
        raw: e.raw,
        prepared: preparedFor(ops),
        plan: planWith(drafts),
        commitBoundary: over.commitBoundary ?? toolCallBoundary(e),
        reading: null,
        countSummaryTokens: (s: string) => Math.ceil(s.length / 4),
        resolveRegionEvidence: over.resolveRegionEvidence ?? e.resolveRegionEvidence,
    })

/* ------------------------------------------------------------------------------------------ *
 * §3.5.2 — drafting
 * ------------------------------------------------------------------------------------------ */

describe("CP-040 §3.5.2 — regionRevisionDraftsFor", () => {
    it("a multi-region prune yields one draft per target, all sharing the one authored key", () => {
        const e = episode()
        const second: AsyncRegionTarget = { ...e.target, partId: "prt_other" }
        const op = regionPruneOp(e, [stagedTarget(e.target), stagedTarget(second)])

        const drafts = regionRevisionDraftsFor(op, authoredKey(e))

        assert.equal(drafts.length, 2)
        assert.deepEqual(
            drafts.map((d) => d.representation),
            [{ kind: "prune" }, { kind: "prune" }],
        )
        assert.deepEqual(drafts.map((d) => d.source), ["prune", "prune"])
        // One authored ACT, several targets — the shape `orderedIntentKeys` deduplicates.
        assert.equal(drafts[0].authoredKey, drafts[1].authoredKey)
        assert.notEqual(drafts[0].stagedRegionKey, drafts[1].stagedRegionKey)
    })

    it("an extract-distill carries the replacement body as the region's new interior", () => {
        const e = episode()
        const drafts = regionRevisionDraftsFor(
            regionDistillOp(e, stagedTarget(e.target), "REFINED BODY"),
            authoredKey(e),
        )
        assert.equal(drafts.length, 1)
        assert.deepEqual(drafts[0].representation, { kind: "extract-distill", text: "REFINED BODY" })
        assert.equal(drafts[0].source, "extract-distill")
    })

    it("a tag outside the exposed set throws rather than drafting nothing", () => {
        const e = episode()
        const bogus = { ...stagedTarget(e.target), region: "task_status" }
        assert.throws(
            () => regionRevisionDraftsFor(regionPruneOp(e, [bogus as any]), authoredKey(e)),
            UnmintableRegionTargetError,
        )
        // POSITIVE CONTROL — the same call with an exposed tag drafts, so the throw above is
        // discriminating rather than the fixture being broken in some other way.
        assert.equal(isAsyncCallbackRegionTag("task_status"), false)
        assert.equal(isAsyncCallbackRegionTag("task_result"), true)
        assert.equal(
            regionRevisionDraftsFor(regionPruneOp(e, [stagedTarget(e.target)]), authoredKey(e)).length,
            1,
        )
    })
})

/* ------------------------------------------------------------------------------------------ *
 * §3.5.2 — bind: ordering, the shared boundary, and failing closed
 * ------------------------------------------------------------------------------------------ */

describe("CP-040 §3.5.2 — bind carries region revisions under the batch's own boundary", () => {
    it("every revision takes the supplied tool-call boundary, and joins orderedIntentKeys", () => {
        const e = episode()
        const op = regionPruneOp(e, [stagedTarget(e.target)])
        const drafts = regionRevisionDraftsFor(op, authoredKey(e))

        const bound = bindWith(e, [op], drafts)

        assert.equal(bound.regionRevisions.length, 1)
        assert.deepEqual(bound.regionRevisions[0].revision.commit, toolCallBoundary(e))
        assert.equal(bound.regionRevisions[0].key, e.key)
        assert.deepEqual(bound.regionRevisions[0].target, e.target)
        // The authored act is visible in the projection the bound fingerprint covers.
        assert.equal(bound.orderedIntentKeys.length, 1)
        assert.deepEqual(bound.orderedIntentKeys[0], authoredKey(e))
    })

    it("an overflow request-tail boundary rides the same field — no AsyncRegionBoundary exists", () => {
        const e = episode()
        const op = regionPruneOp(e, [stagedTarget(e.target)])
        const tail: CommitBoundary = {
            kind: "request-tail",
            messageId: e.messages[2].info.id,
            messageCreatedAt: 1_756_000_100_000,
            tailPartId: e.messages[2].parts[0].id,
            tailPartIndex: 0,
            orderedPartIdsFingerprint: "fp",
        }

        const bound = bindWith(e, [op], regionRevisionDraftsFor(op, authoredKey(e)), {
            commitBoundary: tail,
        })

        assert.deepEqual(bound.regionRevisions[0].revision.commit, tail)
    })

    it("evidence is re-derived once per region even when two drafts share it", () => {
        const e = episode()
        const t = stagedTarget(e.target)
        const distill = regionDistillOp(e, t, "REFINED", 1)
        const prune = regionPruneOp(e, [t], 2)
        const drafts = [
            ...regionRevisionDraftsFor(distill, authoredKey(e, 1)),
            ...regionRevisionDraftsFor(prune, authoredKey(e, 2)),
        ]

        const bound = bindWith(e, [distill, prune], drafts)

        // Both revisions land — the journal is append-only, so a later prune does not erase the
        // distillation that preceded it.
        assert.equal(bound.regionRevisions.length, 2)
        // ...but the region is evidenced ONCE. Evidence is a property of the target, not of a
        // mutation, and a duplicate would put two entries in a fingerprint input that is a set.
        assert.equal(bound.regionEvidence.length, 1)
        assert.equal(bound.regionEvidence[0].key, e.key)
    })

    it("a target that no longer resolves fails the commit CLOSED", () => {
        const e = episode()
        const op = regionPruneOp(e, [stagedTarget(e.target)])
        const drafts = regionRevisionDraftsFor(op, authoredKey(e))

        assert.throws(
            () => bindWith(e, [op], drafts, { resolveRegionEvidence: () => null }),
            UnboundDraftError,
        )
        // POSITIVE CONTROL — the same drafts bind when the REAL resolver answers, so the throw
        // above is the absent evidence and not a broken fixture.
        assert.equal(bindWith(e, [op], drafts).regionRevisions.length, 1)
    })

    it("a staged key disagreeing with the durable triple fails closed", () => {
        const e = episode()
        const op = regionPruneOp(e, [stagedTarget(e.target)])
        const [good] = regionRevisionDraftsFor(op, authoredKey(e))
        const tampered = { ...good, stagedRegionKey: `${good.stagedRegionKey}x` }

        assert.throws(() => bindWith(e, [op], [tampered]), UnboundDraftError)
        // POSITIVE CONTROL — untampered, the same path binds.
        assert.equal(bindWith(e, [op], [good]).regionRevisions.length, 1)
    })

    it("evidence identifying a DIFFERENT target fails closed rather than being preferred", () => {
        const e = episode()
        const op = regionPruneOp(e, [stagedTarget(e.target)])
        const drafts = regionRevisionDraftsFor(op, authoredKey(e))
        const real = e.resolveRegionEvidence(e.target)
        assert.ok(real, "control: the real resolver answers for this target")

        assert.throws(
            () =>
                bindWith(e, [op], drafts, {
                    resolveRegionEvidence: () => ({
                        ...real!,
                        target: { ...real!.target, partId: "prt_somewhere_else" },
                    }),
                }),
            UnboundDraftError,
        )
    })
})

/* ------------------------------------------------------------------------------------------ *
 * §2.15 — the bound fingerprint must see both new collections
 * ------------------------------------------------------------------------------------------ */

describe("CP-040 §3.5.2 — the bound fingerprint discriminates region work", () => {
    const base = {
        managementActivityGeneration: 3,
        planGeneration: 5,
        rawIdentity: "raw-1",
        commitBoundary: {
            kind: "tool-call",
            messageId: "m1",
            partId: "p1",
            callId: "c1",
        } as CommitBoundary,
        orderedIntentKeys: [],
        allocatedIds: [],
        outputRevisions: [],
        completeCompressionTopology: {},
        removals: [],
        exactSummaryBytes: [],
        regionRevisions: [],
        regionEvidence: [],
        ordinaryEffects: { d: 1 },
        overflowEffects: { d: 2 },
    }

    const witness = { parentMessageId: "mA", partId: "pA" } as any
    const revision = (text?: string) => ({
        key: "K",
        authoredKey: base.commitBoundary as any,
        representation: text === undefined ? { kind: "prune" as const } : { kind: "extract-distill" as const, text },
        source: (text === undefined ? "prune" : "extract-distill") as "prune" | "extract-distill",
    })

    it("POSITIVE CONTROL: identical inputs agree", () => {
        assert.equal(computeBoundFingerprint(base as any), computeBoundFingerprint(base as any))
    })

    it("a candidate that revises a region differs from one that does not", () => {
        assert.notEqual(
            computeBoundFingerprint(base as any),
            computeBoundFingerprint({ ...base, regionRevisions: [revision()] } as any),
        )
    })

    it("the distilled BODY is inside the value, not just the representation kind", () => {
        assert.notEqual(
            computeBoundFingerprint({ ...base, regionRevisions: [revision("ONE")] } as any),
            computeBoundFingerprint({ ...base, regionRevisions: [revision("TWO")] } as any),
        )
    })

    it("admitted region evidence is inside the value", () => {
        assert.notEqual(
            computeBoundFingerprint(base as any),
            computeBoundFingerprint({ ...base, regionEvidence: [{ key: "K", witness }] } as any),
        )
    })
})

/* ------------------------------------------------------------------------------------------ *
 * Install, and the journal the materializer reads back
 * ------------------------------------------------------------------------------------------ */

describe("CP-040 §3.5.2 — install writes the sibling journal and evidence store", () => {
    const installed = (e: Episode, drafts: BoundaryFreeRegionRevisionDraft[], ops: StagedOperation[]) => {
        const state = createSessionState()
        const bound = bindWith(e, ops, drafts, { state })
        installStagedQueue(state, prepareStagedQueue(state, [] as any, { debug() {} } as any), bound as any)
        return state
    }

    it("appends the revision under the durable key, and upserts its evidence", () => {
        const e = episode()
        const op = regionPruneOp(e, [stagedTarget(e.target)])
        const state = installed(e, regionRevisionDraftsFor(op, authoredKey(e)), [op])

        assert.equal(state.manage.regionRevisions[e.key]?.length, 1)
        assert.deepEqual(state.manage.regionRevisions[e.key][0].representation, { kind: "prune" })
        assert.equal(state.manage.regionEvidence[e.key]?.target.partId, e.target.partId)
        // The sibling stores stay separate — CP-038's tool journal is untouched.
        assert.deepEqual(state.outputAuthority.outputs.revisions, {})
    })

    it("a second commit APPENDS rather than replacing, and does not write through a clone", () => {
        const e = episode()
        const first = regionDistillOp(e, stagedTarget(e.target), "REFINED", 1)
        const state = installed(e, regionRevisionDraftsFor(first, authoredKey(e, 1)), [first])

        // The clone a speculative valuation or a persist-before-swap projection would take.
        const cloned = { ...state.manage.regionRevisions }
        const snapshotLength = cloned[e.key].length

        const second = regionPruneOp(e, [stagedTarget(e.target)], 2)
        const bound = bindWith(e, [second], regionRevisionDraftsFor(second, authoredKey(e, 2)), { state })
        installStagedQueue(state, prepareStagedQueue(state, [] as any, { debug() {} } as any), bound as any)

        assert.equal(state.manage.regionRevisions[e.key].length, 2, "append, not replace")
        assert.deepEqual(state.manage.regionRevisions[e.key][0].representation, {
            kind: "extract-distill",
            text: "REFINED",
        })
        assert.deepEqual(state.manage.regionRevisions[e.key][1].representation, { kind: "prune" })
        // IMMUTABILITY. Install assigns a fresh array; a `push` would have grown the clone too.
        assert.equal(cloned[e.key].length, snapshotLength, "the clone was not written through")
    })
})

describe("CP-040 §3.5.1 — the materializer reads the installed journal (the B2 hazard)", () => {
    /**
     * THE TEST THAT FAILS IF `buildAsyncRegionContext` STOPS THREADING THE JOURNAL.
     *
     * B2 shipped `journal: undefined` here, inert only because nothing could write a revision.
     * With B3's install live, an unthreaded journal makes the materializer select no revision and
     * report a PRUNED region as `raw` — re-offering a body the agent removed. Each case below
     * pins one arm; the first is the positive control that makes the other two mean something.
     */
    const activeFor = (state: SessionState, e: Episode) => {
        const context = buildAsyncRegionContext(state, e.messages as any)
        // THE REAL EVIDENCE STORE, not an empty one, because this fixture installs through the
        // production path and its messages are unchanged between install and materialization. So
        // every case here is also a corroboration positive control: a freshly installed region
        // MUST corroborate, and if the slot check ever mis-scanned or treated `dropped` as
        // contradiction, these three cases would refuse instead of reporting their form.
        return materializeRegionRef(
            context,
            "msg0002-task_result",
            e.target.parentMessageId,
            state.manage.regionEvidence,
        )
    }

    const commit = (state: SessionState, e: Episode, op: StagedOperation, key: AuthoredMutationKey) => {
        const bound = bindWith(e, [op], regionRevisionDraftsFor(op, key), { state })
        installStagedQueue(state, prepareStagedQueue(state, [] as any, { debug() {} } as any), bound as any)
    }

    it("POSITIVE CONTROL: with no revision installed, the region is raw", () => {
        const e = episode()
        const got = activeFor(createSessionState(), e)
        assert.ok(got)
        assert.equal(got!.active.kind, "raw")
    })

    it("after a committed prune it is journal-prune, never raw", () => {
        const e = episode()
        const state = createSessionState()
        commit(state, e, regionPruneOp(e, [stagedTarget(e.target)]), authoredKey(e))

        const got = activeFor(state, e)
        assert.ok(got)
        assert.equal(
            got!.active.kind,
            "journal-prune",
            "an unthreaded journal would report `raw` here — that is the regression this pins",
        )
    })

    it("after a committed extract-distill it is journal-body, carrying the new interior", () => {
        const e = episode()
        const state = createSessionState()
        commit(state, e, regionDistillOp(e, stagedTarget(e.target), "REFINED INTERIOR"), authoredKey(e))

        const got = activeFor(state, e)
        assert.ok(got)
        assert.equal(got!.active.kind, "journal-body")
        if (got!.active.kind !== "journal-body") return
        assert.equal(got!.active.body, "REFINED INTERIOR")
        // Envelope preservation: only the interior moved.
        assert.ok(got!.active.canonicalPartText.startsWith("<task "))
        assert.ok(got!.active.canonicalPartText.includes("REFINED INTERIOR"))
        assert.ok(got!.active.canonicalPartText.trimEnd().endsWith("</task>"))
    })

    it("commitSurvives needs no region case — a dead boundary simply is not selected", () => {
        const e = episode()
        const state = createSessionState()
        commit(state, e, regionPruneOp(e, [stagedTarget(e.target)]), authoredKey(e))
        assert.equal(activeFor(state, e)!.active.kind, "journal-prune", "control: it applies")

        // Point the stored revision's boundary at a part that does not exist. Nothing
        // region-specific is consulted: this is the ordinary `CommitBoundary` machinery, which is
        // exactly why §3.5.2 forbids adding a case to it.
        state.manage.regionRevisions[e.key] = state.manage.regionRevisions[e.key].map((r) => ({
            ...r,
            commit: { kind: "tool-call", messageId: e.startMessageId, partId: "prt_gone", callId: "c_gone" },
        }))

        assert.equal(
            activeFor(state, e)!.active.kind,
            "raw",
            "a revision whose authoring save-point no longer survives falls back to raw",
        )
    })
})

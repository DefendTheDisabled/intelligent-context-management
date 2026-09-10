import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import * as fs from "node:fs/promises"

import { buildRawMessageIndex, commitSurvives } from "../lib/messages/active-representation.js"
import { computeOrderedPartIdsFingerprint } from "../lib/state/fingerprints.js"
import { asyncRegionKey, classifyAsyncCallbacks } from "../lib/messages/async-task-return.js"
import {
    bindCommitCandidate,
    regionEvidenceResolver,
    UnboundDraftError,
} from "../lib/state/bind.js"
import { regionRevisionDraftsFor } from "../lib/state/staged-queue.js"
import { createSessionState, restoreFromPersistence } from "../lib/state/state.js"
import { PersistedStateError, validatePersistedV4 } from "../lib/state/migration.js"
import {
    decodeLegacySessionBytes,
    getSessionFilePath,
    loadSessionState,
    snapshotPersistedSessionState,
} from "../lib/state/persistence.js"
import { decodeCandidateV7 } from "../lib/state/output-authority-transaction-candidate.js"
import { establishTestOrdinaryEpoch } from "./ordinary-epoch-fixture.js"
import { inheritedReadingCutoffFor } from "../lib/token-utils.js"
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
 * CP-ctx-056 — validator/producer coherence.
 *
 * Six bounded repairs. These cases establish each repair's REFUSAL and its adjacent preservation
 * controls, and every one is mutation-discriminated with its named victim asserted
 * (`scripts/cp056-mutation-survival.mjs`). They do NOT discharge all of §6: the independent audit
 * recorded open gaps. Two are now closed and the list is shortened rather than left stale:
 * R-3's cold-load refusal is exercised here through the real `loadSessionState`, and R-1's
 * staging premise - that an unrecordable identity is ADMITTED at staging because the floor sits
 * at bind - is exercised in `cp056-r1-real-paths.test.ts`.
 *
 * THREE GAPS REMAIN OPEN, and this file does not cover them: R-1 is still not driven through
 * either real caller (explicit `execute-management` or the overflow auto-apply path), so the
 * withholding fallback and the multi-target refusal are unproven; R-8 stops at the discard
 * rather than a flush/cold-reload cycle; and R-6 does not exercise the real fork handler. They
 * are named in the implementation report rather than implied to be covered here. Three standards shape almost every case below and are worth stating once:
 *
 *  1. AN ACCEPTANCE TEST DRIVES THE PRODUCER. Where a record is produced by ICM, it is produced
 *     here by the real producer — the real classifier, the real evidence resolver, the real
 *     drafter, real `bindCommitCandidate` — never hand-written into the shape a consumer expects.
 *     A hand-built fixture asserts a contract the producer never signed, which is exactly how a
 *     compound-ref preserve defect survived nine days inside a 2,300-test suite.
 *  2. A DECODER NEGATIVE MUTATES THE PRODUCED RECORD rather than substituting a hand-built
 *     "valid" shape, so the negative and its positive differ in exactly one field.
 *  3. EVERY FIXTURE ASSERTS ITS OWN PREMISE. A malformed fixture must fail as a fixture, not as
 *     a defect — and a negative control that passes against a broken fixture establishes nothing.
 *
 * Where a case is a PRESERVATION control rather than a new gate, it says so.
 */

const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {} }

/* ------------------------------------------------------------------------------------------ *
 * Shared async-episode harness — real envelopes, real classification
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

const CALLBACK_TEXT = bytes("completed.evidence_line")

let seq = 0
const nextPartId = () => `prt_cp056${String(++seq).padStart(21, "0")}`

const callbackMessage = (): any => ({
    info: {
        id: `msg_callback${String(++seq).padStart(18, "0")}`,
        role: "user",
        sessionID: PARENT,
        time: { created: 1_756_000_100_000 },
    },
    parts: [{ id: nextPartId(), type: "text", synthetic: true, text: CALLBACK_TEXT }],
})

/**
 * A finalized Task-start part. `callId` is a PARAMETER because the whole of R-1 turns on the
 * empty case being something ICM's own classifier really produces, not something a test asserts.
 */
const taskStartMessage = (callId: string): any => ({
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
            callID: callId,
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

const humanMessage = (): any => ({
    info: {
        id: `msg_human${String(++seq).padStart(21, "0")}`,
        role: "user",
        sessionID: PARENT,
        time: { created: 1 },
    },
    parts: [{ id: nextPartId(), type: "text", text: "THE ACTUAL INSTRUCTION" }],
})

/** instruction, task start, callback — the shape a real async episode produces. */
const authoringMessage = (partId: string, callId: string): any => ({
    info: {
        id: `msg_authoring${String(++seq).padStart(17, "0")}`,
        role: "assistant",
        sessionID: PARENT,
        time: { created: 1_756_000_200_000 },
    },
    parts: [
        { id: nextPartId(), type: "step-start" },
        {
            id: partId,
            type: "tool",
            tool: "execute-management",
            callID: callId,
            state: { status: "completed" },
        },
    ],
})

const episode = (startCallId: string) => {
    // THE AUTHORING CALL IS A REAL PART. `commitSurvives`'s `tool-call` arm requires `partId`
    // AND `callId` to match on the SAME part (`active-representation.ts:247-258`). An earlier
    // revision of this file pointed the boundary at the TASK-START part while giving it a
    // separate authoring call id, so the two identities could never agree and every revision
    // built here was permanently inert - under a case titled "a genuinely produced region graph
    // validates". Building the authoring part is what makes the boundary name something that
    // actually survives.
    const authorPartId = nextPartId()
    const authorCallId = `toolu_authoring${String(++seq).padStart(8, "0")}`
    const authoring = authoringMessage(authorPartId, authorCallId)
    const messages = [humanMessage(), taskStartMessage(startCallId), callbackMessage(), authoring]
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
        target,
        key: asyncRegionKey(target),
        callbackMessageId: callback.info.id,
        startMessageId: messages[1].info.id,
        startPartId: messages[1].parts[1].id,
        authorMessageId: authoring.info.id,
        authorPartId,
        authorCallId,
        classifications: classifyAsyncCallbacks(messages),
        /** The REAL production closure, not a reconstruction of it. */
        resolveRegionEvidence: regionEvidenceResolver(messages, raw),
    }
}

type Episode = ReturnType<typeof episode>

const authoredKey = (e: Episode): AuthoredMutationKey => ({
    messageOrdinal: 3,
    messageCreatedAt: 1_756_000_200_000,
    messageId: e.authorMessageId,
    partIndex: 1,
    partId: e.authorPartId,
    callId: e.authorCallId,
})

const toolCallBoundary = (e: Episode): CommitBoundary => ({
    kind: "tool-call",
    messageId: e.authorMessageId,
    partId: e.authorPartId,
    callId: e.authorCallId,
})

const stagedTarget = (t: AsyncRegionTarget): StagedRegionTarget => ({
    regionKey: asyncRegionKey(t),
    parentMessageId: t.parentMessageId,
    partId: t.partId,
    region: t.region,
    ref: `msg0002-${t.region}`,
    beforeTokens: 400,
    afterTokens: 60,
})

const regionPruneOp = (e: Episode, targets: StagedRegionTarget[]): StagedOperation =>
    ({
        seq: 1,
        tool: "prune",
        plannedDelta: targets.reduce((n, t) => n + (t.beforeTokens - t.afterTokens), 0),
        origins: new Map(),
        authoredKey: authoredKey(e),
        regions: targets,
    }) as unknown as StagedOperation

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
        totalDelta: 0,
        preAnchorDelta: 0,
        postAnchorDelta: 0,
        legacyTotalDelta: 0,
        legacyPreAnchorDelta: 0,
        legacyPostAnchorDelta: 0,
        creditedTokens: 0,
    },
})

const bindEpisode = (e: Episode, state?: SessionState) => {
    const op = regionPruneOp(e, [stagedTarget(e.target)])
    const drafts = regionRevisionDraftsFor(op, authoredKey(e))
    return bindCommitCandidate({
        state: state ?? createSessionState(),
        raw: e.raw,
        prepared: preparedFor([op]),
        plan: planWith(drafts),
        commitBoundary: toolCallBoundary(e),
        reading: null,
        countSummaryTokens: (s: string) => Math.ceil(s.length / 4),
        resolveRegionEvidence: e.resolveRegionEvidence,
    })
}

/* ------------------------------------------------------------------------------------------ *
 * R-1 — refuse an unrecordable source identity before binding a region
 * ------------------------------------------------------------------------------------------ */

/** §4.1's exact model-visible string, with the label substituted. Pinned, not paraphrased. */
const r1Message = (label: string) =>
    `Cannot commit the queued task-return operation for ${label}: its source Task has no call ` +
    `identifier. No queued management changes were applied and the queue is retained; retrying ` +
    `unchanged cannot supply the identifier.`

describe("CP-ctx-056 R-1 — unrecordable source identity is refused at bind", () => {
    it("PREMISE: ICM's OWN classifier really pairs a Task start whose callID is empty", () => {
        const e = episode("")
        // This is the case's whole foundation, and it is asserted rather than assumed. If the
        // classifier declined to pair an empty-callID start, R-1 would be guarding an
        // unreachable state and every case below would be theatre.
        const evidence = e.resolveRegionEvidence(e.target)
        assert.ok(evidence, "the callback must genuinely resolve — the defect is not 'unresolvable'")
        assert.equal(
            evidence.witness.sourceTaskCallId,
            "",
            "pairing consumes the start through its positional fallback but writes the ORIGINAL " +
                "empty callID into the witness",
        )
        // CONFUSABLE POSITIVE — the same harness with a normal callID produces a usable witness,
        // so the empty result above is a property of the callID and not of the harness.
        const ok = episode("toolu_normal0001")
        const okEvidence = ok.resolveRegionEvidence(ok.target)
        assert.ok(okEvidence, "control: a normal episode must also resolve")
        assert.equal(okEvidence.witness.sourceTaskCallId, "toolu_normal0001")
    })

    it("refuses with the exact §4.1 string, naming the agent's own ref when mappings agree", () => {
        const e = episode("")
        const state = createSessionState()
        state.messageRefs.byRawId.set(e.callbackMessageId, "msg0002")
        state.messageRefs.byRef.set("msg0002", e.callbackMessageId)

        assert.throws(
            () => bindEpisode(e, state),
            (error: any) => {
                assert.ok(error instanceof UnboundDraftError, "must be the dedicated bind refusal")
                // BYTE-EXACT. The string is model-visible and was settled on user review; a
                // paraphrase-tolerant assertion would not notice it drifting.
                assert.equal(error.message, r1Message("msg0002-task_result"))
                return true
            },
        )
    })

    it("falls back to an honest raw-parent description, and invents no ref", () => {
        // (a) no forward mapping at all.
        const bare = episode("")
        assert.throws(
            () => bindEpisode(bare, createSessionState()),
            (error: any) => {
                assert.equal(
                    error.message,
                    r1Message(`raw callback ${JSON.stringify(bare.callbackMessageId)} (task_result)`),
                )
                return true
            },
        )

        // (b) forward mapping present but the RECIPROCAL mapping disagrees — a stale or
        // one-sided entry. The label must not claim a ref the agent never saw for this message.
        const stale = episode("")
        const state = createSessionState()
        state.messageRefs.byRawId.set(stale.callbackMessageId, "msg0002")
        state.messageRefs.byRef.set("msg0002", "msg_some_other_message")
        assert.throws(
            () => bindEpisode(stale, state),
            (error: any) => {
                assert.equal(
                    error.message,
                    r1Message(`raw callback ${JSON.stringify(stale.callbackMessageId)} (task_result)`),
                )
                assert.ok(!/msg0002/.test(error.message), "must not name the contradicted ref")
                return true
            },
        )
    })

    it("discloses no callback content, prompt, description or summary", () => {
        const e = episode("")
        const state = createSessionState()
        // ALL FOUR CLASSES ARE PUT GENUINELY IN SCOPE, because an assertion against a class the
        // fixture never carried is vacuous - it would pass just as well against a build that
        // leaked freely. The description and callback body arrive with the episode; the prompt is
        // the human message's text; the summary is seeded here so there is one to leak.
        const SUMMARY_SENTINEL = "SUMMARY-SENTINEL-DO-NOT-LEAK-8f3a"
        state.compressSummaries = [
            { blockId: 1, anchorMessageId: "msg_a", summary: SUMMARY_SENTINEL },
        ]
        assert.throws(
            () => bindEpisode(e, state),
            (error: any) => {
                const m: string = error.message
                assert.ok(!m.includes("run the analysis"), "no source description")
                assert.ok(!m.includes("THE ACTUAL INSTRUCTION"), "no user prompt")
                assert.ok(!m.includes(SUMMARY_SENTINEL), "no compression summary")
                // THE WHOLE BODY, not a 40-character prefix. A prefix check passes a leak of the
                // middle or the tail, which is most of what there is to leak.
                const mid = Math.floor(CALLBACK_TEXT.length / 2)
                for (const [label, slice] of [
                    ["head", CALLBACK_TEXT.slice(0, 40)],
                    ["middle", CALLBACK_TEXT.slice(mid, mid + 40)],
                    ["tail", CALLBACK_TEXT.slice(-40)],
                ] as const) {
                    // The slice itself is asserted non-trivial: a degenerate slice would make the
                    // check below pass without testing anything.
                    assert.ok(slice.length >= 20, `fixture: the ${label} slice is substantial`)
                    assert.ok(!m.includes(slice), `no callback body (${label})`)
                }
                return true
            },
        )
    })

    it("CONFUSABLE POSITIVE: a normal nonempty call ID binds and carries its evidence", () => {
        const e = episode("toolu_normal0002")
        const bound = bindEpisode(e)
        assert.equal(bound.regionEvidence.length, 1, "evidence was appended")
        assert.equal(
            bound.regionEvidence[0].evidence.witness.sourceTaskCallId,
            "toolu_normal0002",
        )
        assert.equal(bound.regionRevisions.length, 1, "the revision was bound")
    })
})

/* ------------------------------------------------------------------------------------------ *
 * R-2 — validate the region replay/fork contract
 * ------------------------------------------------------------------------------------------ */

/**
 * A v6-shaped persisted object carrying a REAL bound region graph. The evidence and revisions
 * come from `bindCommitCandidate`; only the envelope around them is assembled here, and the
 * envelope is not what R-2 validates.
 */
function producedRegionState(): { persisted: any; key: string } {
    const e = episode("toolu_r2source0001")
    const bound = bindEpisode(e)
    const evidenceEntry = bound.regionEvidence[0]
    const revisionEntry = bound.regionRevisions[0]
    assert.ok(evidenceEntry && revisionEntry, "PREMISE: bind really produced a region graph")
    // PRESENCE IS NOT SURVIVAL, and only survival makes this a live positive. A commit whose
    // `partId`/`callId` cannot both resolve on one part is shape-valid but permanently inert:
    // `materializeActiveAsyncRegion` selects on `commitSurvives` ALONE, so an inert revision is
    // never the active form and any downstream case built on it would pass identically whether
    // or not the code under test worked. Asserted here so a fixture regression fails AS A
    // FIXTURE rather than surfacing as a defect somewhere else.
    assert.equal(
        commitSurvives(revisionEntry.revision.commit, e.raw, computeOrderedPartIdsFingerprint),
        true,
        "PREMISE: the produced revision's commit boundary actually survives in this array",
    )
    return {
        key: String(evidenceEntry.key),
        persisted: {
            persistedVersion: 6,
            compressionOmissionAuthority: "journal",
            legacyCompressedMessageIds: [],
            stats: { manageTokenCounter: 0, totalManageTokens: 0 },
            manage: {
                toolIds: [],
                revisions: {},
                regionEvidence: { [String(evidenceEntry.key)]: evidenceEntry.evidence },
                regionRevisions: { [String(revisionEntry.key)]: [revisionEntry.revision] },
            },
        },
    }
}

const validateProduced = (persisted: any) =>
    validatePersistedV4(persisted, 6, "cp056-r2", "/tmp/cp056-r2.json")

describe("CP-ctx-056 R-2 — region revisions must carry what replay and fork consume", () => {
    it("PREMISE + POSITIVE: a genuinely produced region graph validates", () => {
        const { persisted } = producedRegionState()
        assert.doesNotThrow(() => validateProduced(persisted))
    })

    it("a tool-call commit missing any identifier is refused", () => {
        for (const field of ["messageId", "partId", "callId"] as const) {
            const { persisted, key } = producedRegionState()
            // MUTATE THE PRODUCED RECORD — one field, from the shape bind actually emitted.
            delete persisted.manage.regionRevisions[key][0].commit[field]
            assert.throws(
                () => validateProduced(persisted),
                (error: any) =>
                    error instanceof PersistedStateError &&
                    new RegExp(`tool-call commit lacking ${field}`).test(error.message),
                `a tool-call commit without ${field} must be refused`,
            )
        }
    })

    it("the three impossible region boundary discriminators are refused", () => {
        // No region commit producer emits these. `legacy-unanchored` is the sharpest case: it
        // ALWAYS survives replay, so admitting it would make an invalid region revision
        // permanently unfalsifiable rather than merely wrong.
        for (const kind of ["after-part", "legacy-message", "legacy-unanchored"] as const) {
            const { persisted, key } = producedRegionState()
            persisted.manage.regionRevisions[key][0].commit = { kind }
            assert.throws(
                () => validateProduced(persisted),
                (error: any) =>
                    error instanceof PersistedStateError &&
                    new RegExp(`kind ${kind}, which no region commit produces`).test(error.message),
                `${kind} must be refused for a region revision`,
            )
        }
    })

    it("a request-tail commit's identities and index are checked", () => {
        const base = () => {
            const produced = producedRegionState()
            produced.persisted.manage.regionRevisions[produced.key][0].commit = {
                kind: "request-tail",
                messageId: "msg_author",
                messageCreatedAt: 5,
                tailPartId: "prt_tail",
                tailPartIndex: 0,
                orderedPartIdsFingerprint: "f".repeat(8),
            }
            return produced
        }
        // PREMISE: the request-tail shape this case mutates is itself valid, so each failure
        // below is attributable to the one field it changed.
        assert.doesNotThrow(() => validateProduced(base().persisted))

        for (const field of ["messageId", "tailPartId", "orderedPartIdsFingerprint"] as const) {
            const { persisted, key } = base()
            persisted.manage.regionRevisions[key][0].commit[field] = ""
            assert.throws(
                () => validateProduced(persisted),
                (error: any) =>
                    error instanceof PersistedStateError &&
                    new RegExp(`request-tail commit lacking ${field}`).test(error.message),
            )
        }
        // Replay INDEXES and SLICES with this value, so a fractional or negative position has no
        // recorded meaning. Zero is legal and is covered by the premise assertion above.
        for (const bad of [-1, 1.5, Number.NaN]) {
            const { persisted, key } = base()
            persisted.manage.regionRevisions[key][0].commit.tailPartIndex = bad
            assert.throws(
                () => validateProduced(persisted),
                (error: any) =>
                    error instanceof PersistedStateError &&
                    /tailPartIndex is not a non-negative integer/.test(error.message),
                `tailPartIndex ${String(bad)} must be refused`,
            )
        }
    })

    it("an authored key missing an author identity is refused", () => {
        for (const field of ["messageId", "callId"] as const) {
            const { persisted, key } = producedRegionState()
            persisted.manage.regionRevisions[key][0].authoredKey[field] = ""
            assert.throws(
                () => validateProduced(persisted),
                (error: any) =>
                    error instanceof PersistedStateError &&
                    new RegExp(`authored key lacking ${field}`).test(error.message),
            )
        }
    })

    it("PRESERVATION: the shared boundary kinds still validate for NON-region records", () => {
        // The load-bearing control. If R-2 had been implemented by narrowing the shared
        // `KNOWN_COMMIT_KINDS`, this case would fail — so a change to that set cannot masquerade
        // as the local region fix.
        const { persisted } = producedRegionState()
        persisted.manage.revisions = {
            "toolu_output0001": [
                { representation: { kind: "prune" }, commit: { kind: "legacy-unanchored" } },
                { representation: { kind: "prune" }, commit: { kind: "legacy-message", messageId: "m" } },
            ],
        }
        assert.doesNotThrow(
            () => validateProduced(persisted),
            "historical output-revision boundary kinds must remain valid",
        )
    })

    it("PRESERVATION: an authentic revision whose author later disappeared still LOADS", () => {
        // Shape rejection and ordinary attrition are different things. This record names an
        // author that no longer exists in raw; it is structurally valid historical data whose
        // revision simply stops surviving. Refusing it would confuse cleanup with corruption.
        const { persisted, key } = producedRegionState()
        persisted.manage.regionRevisions[key][0].commit.messageId = "msg_long_since_cleaned_up"
        persisted.manage.regionRevisions[key][0].authoredKey.messageId = "msg_long_since_cleaned_up"
        assert.doesNotThrow(() => validateProduced(persisted))
    })
})

/* ------------------------------------------------------------------------------------------ *
 * R-3 — validate the pre-v6 summary input before filtering
 * ------------------------------------------------------------------------------------------ */

const legacyEnvelope = (over: Record<string, unknown> = {}): any => ({
    persistedVersion: 3,
    stats: { manageTokenCounter: 0, totalManageTokens: 0 },
    manage: { toolIds: [], messageIds: ["hidden-message"] },
    ...over,
})

const decodeLegacy = (value: unknown) =>
    decodeLegacySessionBytes(
        Buffer.from(JSON.stringify(value), "utf8"),
        "cp056-r3",
        noopLogger,
        "/tmp/cp056-r3.json",
    )

describe("CP-ctx-056 R-3 — malformed pre-v6 summaries are refused, not filtered away", () => {
    it("PREMISE: the same envelope with VALID summaries decodes and keeps them", () => {
        // Without this, every refusal below could be caused by the envelope rather than by the
        // summary under test.
        const decoded = decodeLegacy(
            legacyEnvelope({
                compressSummaries: [{ anchorMessageId: "msg_a", summary: "kept" }],
            }),
        )
        assert.equal(decoded.compressSummaries.length, 1)
        assert.equal(decoded.compressSummaries[0].summary, "kept")
        // THE ASSIGNED ID, asserted. This fixture deliberately omits `blockId`, so the decoder
        // must allocate one - and without this line the case would stay green if allocation
        // stopped entirely, which is the failure it is positioned to catch.
        assert.equal(typeof decoded.compressSummaries[0].blockId, "number")
        assert.ok(
            Number.isInteger(decoded.compressSummaries[0].blockId) &&
                decoded.compressSummaries[0].blockId >= 1,
            "an id was allocated, not left undefined",
        )
    })

    it("refuses a malformed summary rather than silently dropping it", () => {
        // THE LOSS WITNESS. The floor still names a hidden message; filtering the summary would
        // leave a v7 candidate omitting that message with no summary record standing for it, and
        // neither deleting the floor entry nor inventing a summary is possible from these bytes.
        const cases: Array<[string, unknown, RegExp]> = [
            ["present non-array", { anchorMessageId: "a", summary: "s" }, /is present but is not an array/],
            ["non-record entry", [null], /\[0\] is not an object/],
            ["non-string anchor", [{ anchorMessageId: 7, summary: "s" }], /\[0\]\.anchorMessageId is not a string/],
            ["EMPTY anchor", [{ anchorMessageId: "", summary: "s" }], /\[0\]\.anchorMessageId is empty/],
            ["non-string body", [{ anchorMessageId: "a", summary: 7 }], /\[0\]\.summary is not a string/],
        ]
        for (const [name, compressSummaries, expected] of cases) {
            assert.throws(
                () => decodeLegacy(legacyEnvelope({ compressSummaries })),
                (error: any) => error instanceof PersistedStateError && expected.test(error.message),
                `${name} must be refused`,
            )
        }
    })

    it("reports a field path and shape reason, never the summary value", () => {
        assert.throws(
            () =>
                decodeLegacy(
                    legacyEnvelope({
                        compressSummaries: [
                            { anchorMessageId: "a", summary: "SECRET AGENT-AUTHORED PROSE" },
                            { anchorMessageId: "", summary: "also secret" },
                        ],
                    }),
                ),
            (error: any) => {
                assert.ok(/compressSummaries\[1\]\.anchorMessageId/.test(error.message))
                assert.ok(!/SECRET AGENT-AUTHORED PROSE/.test(error.message))
                assert.ok(!/also secret/.test(error.message))
                return true
            },
        )
    })

    it("an ABSENT collection keeps its historical empty default", () => {
        const decoded = decodeLegacy(legacyEnvelope())
        assert.deepEqual(decoded.compressSummaries, [], "absent stays absent, and is not refused")
    })

    it("EMPTY summary text remains legal — this is a shape gate, not a content policy", () => {
        const decoded = decodeLegacy(
            legacyEnvelope({ compressSummaries: [{ anchorMessageId: "msg_a", summary: "" }] }),
        )
        assert.equal(decoded.compressSummaries.length, 1)
    })

    it("covers the v4/v5 legacy route as well as pre-v4", () => {
        for (const persistedVersion of [4, 5]) {
            assert.throws(
                () =>
                    decodeLegacy(
                        legacyEnvelope({
                            persistedVersion,
                            compressionOmissionAuthority: "journal",
                            legacyCompressedMessageIds: [],
                            manage: { toolIds: [], revisions: {} },
                            compressSummaries: [{ anchorMessageId: "", summary: "s" }],
                        }),
                    ),
                (error: any) => error instanceof PersistedStateError,
                `v${persistedVersion} must reach the same gate`,
            )
        }
    })

    it("SCOPE: version 6 is NOT tightened by this repair", () => {
        // The v6 entrance has its own strict normalizer and is a preservation control, not a
        // surface R-3 touches. An empty anchor at v6 must still pass THIS gate — proving the
        // version scope is real rather than incidental.
        assert.doesNotThrow(() =>
            decodeLegacy({
                persistedVersion: 6,
                compressionOmissionAuthority: "journal",
                legacyCompressedMessageIds: [],
                stats: { manageTokenCounter: 0, totalManageTokens: 0 },
                manage: { toolIds: [], revisions: {}, regionEvidence: {}, regionRevisions: {} },
                compressSummaries: [{ anchorMessageId: "", summary: "s", blockId: 1 }],
            }),
        )
    })
})

/* ------------------------------------------------------------------------------------------ *
 * R-6 — a present unusable inherited reading is not "no reading"
 * ------------------------------------------------------------------------------------------ */

const assistantWithReading = (created: unknown): any => ({
    info: {
        id: "msg_reading0001",
        role: "assistant",
        tokens: { output: 100, reasoning: 0 },
        ...(created === undefined ? { time: {} } : { time: { created } }),
    },
    parts: [],
})

describe("CP-ctx-056 R-6 — absent and invalid-present readings are different answers", () => {
    it("no tokenized assistant returns undefined — a real answer, not a failure", () => {
        assert.equal(inheritedReadingCutoffFor([]), undefined)
        // The confusable positive: an assistant with NO tokenized usage is still "no reading".
        const untokenized: any = {
            info: { id: "m", role: "assistant", tokens: { output: 0, reasoning: 0 }, time: { created: 5 } },
            parts: [],
        }
        assert.equal(inheritedReadingCutoffFor([untokenized]), undefined)
    })

    it("a valid reading returns its creation time", () => {
        assert.equal(inheritedReadingCutoffFor([assistantWithReading(1_700_000_000_000)]), 1_700_000_000_000)
        assert.equal(inheritedReadingCutoffFor([assistantWithReading(0)]), 0, "zero is a legal instant")
    })

    it("a PRESENT reading with an unusable timestamp throws the fixed value-free error", () => {
        // The decisive negative is a present tokenized assistant with MISSING time — previously
        // indistinguishable from "no reading", which silently disarmed the guard it exists for.
        for (const bad of [undefined, "1700000000000", Number.NaN, Infinity, -1, 1.5]) {
            assert.throws(
                () => inheritedReadingCutoffFor([assistantWithReading(bad)]),
                (error: any) => {
                    assert.equal(
                        error.message,
                        "Inherited reading has no usable creation timestamp; refusing reduced ICM state transfer.",
                    )
                    // Value-free: the offending value must not be echoed.
                    assert.ok(!error.message.includes(String(bad)))
                    return true
                },
                `time.created ${String(bad)} must be refused`,
            )
        }
    })
})

/* ------------------------------------------------------------------------------------------ *
 * R-7 — checkpoint identity admission
 * ------------------------------------------------------------------------------------------ */

const withInitControl = (checkpointEpoch: unknown): any => ({
    persistedVersion: 6,
    compressionOmissionAuthority: "journal",
    legacyCompressedMessageIds: [],
    stats: { manageTokenCounter: 0, totalManageTokens: 0 },
    manage: { toolIds: [], revisions: {}, regionEvidence: {}, regionRevisions: {} },
    initControlRecord: {
        invoker: { kind: "tool-call", messageId: "m", partId: "p", callId: "c" },
        preCommandInitManagementUsedThisEpoch: false,
        checkpointEpoch,
    },
})

describe("CP-ctx-056 R-7 — the checkpoint epoch admits one domain at both sites", () => {
    it("PREMISE + POSITIVE: zero, ordinary safe integers and absence all remain valid", () => {
        for (const epoch of [0, 1, 4, Number.MAX_SAFE_INTEGER]) {
            assert.doesNotThrow(
                () => validatePersistedV4(withInitControl(epoch), 6, "s", "/tmp/f.json"),
                `epoch ${epoch} must remain admissible`,
            )
        }
        const absent = withInitControl(0)
        delete absent.initControlRecord
        assert.doesNotThrow(
            () => validatePersistedV4(absent, 6, "s", "/tmp/f.json"),
            "historical absence stays legal",
        )
    })

    it("the NESTED epoch now refuses negatives, as the top-level one always did", () => {
        // The repaired case. A negative nested epoch could never equal the live epoch, so the
        // record would be cleared as "epoch advanced" on the first transform after every resume
        // — a restored branch control that silently self-destructs instead of being refused.
        // `MAX_SAFE_INTEGER + 1` is a PRESERVATION control at this gate: the pre-fix nested rule
        // already required a safe integer, so it was refused before and after. It is listed
        // because it is the value that separates the two gates' domains (see the top-level case).
        for (const bad of [-1, -0.5, 1.5, Number.NaN, "3", null, Number.MAX_SAFE_INTEGER + 1]) {
            assert.throws(
                () => validatePersistedV4(withInitControl(bad), 6, "s", "/tmp/f.json"),
                (error: any) =>
                    error instanceof PersistedStateError &&
                    /checkpointEpoch is not a non-negative integer/.test(error.message),
                `nested epoch ${String(bad)} must be refused`,
            )
        }
    })

    it("the TOP-LEVEL epoch admits the same domain, through a PRODUCED v7 envelope", () => {
        // This case exists because its absence was measured. Restoring the top-level gate's
        // pre-fix behaviour killed ZERO of this CP's other cases: they all drive
        // `validatePersistedV4`, which reaches only the NESTED gate. A repair with no
        // discriminating coverage is a repair no test can tell from its own absence.
        const producedBytes = (checkpointEpoch: unknown): Buffer => {
            const state = establishTestOrdinaryEpoch(createSessionState())
            state.checkpointEpoch = 3
            // PRODUCED by the real snapshot writer, then mutated in exactly ONE field — never a
            // hand-built "valid" shape substituted for the producer's output.
            const envelope = JSON.parse(JSON.stringify(snapshotPersistedSessionState(state)))
            envelope.session.checkpointEpoch = checkpointEpoch
            return Buffer.from(JSON.stringify(envelope), "utf8")
        }

        // PREMISE + POSITIVE: the produced envelope really decodes with a legal epoch, so each
        // refusal below is attributable to the one field it changed.
        assert.doesNotThrow(() => decodeCandidateV7(producedBytes(3), []))
        assert.doesNotThrow(() => decodeCandidateV7(producedBytes(0), []), "zero stays legal")

        // The repaired incoherence: a FRACTIONAL epoch was admitted here while the nested twin
        // required an integer — one scope key with two admission domains depending on which copy
        // a reader reached.
        // `MAX_SAFE_INTEGER + 1` DISCRIMINATES here and nowhere else: it is finite and
        // non-negative, so the pre-fix top-level rule (`isFinite && >= 0`) admitted it while the
        // nested twin refused it. It is the exact value at which the two domains disagreed.
        for (const bad of [3.5, -1, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
            assert.throws(
                () => decodeCandidateV7(producedBytes(bad), []),
                (error: any) => /Malformed checkpointEpoch/.test(error.message),
                `top-level epoch ${String(bad)} must be refused`,
            )
        }
    })

    it("SCOPE: resetCount keeps its own meaning and is not tightened", () => {
        // R-7 repairs the epoch's admission. `resetCount` is a MIXED, non-authorizing diagnostic
        // and keeps the finite-non-negative rule it already had — narrowing it would be scope
        // creep wearing this repair's name.
        const state = withInitControl(0)
        state.resetCount = 2.5
        assert.doesNotThrow(
            () => validatePersistedV4(state, 6, "s", "/tmp/f.json"),
            "validatePersistedV4 does not own resetCount's domain, and R-7 did not give it one",
        )
    })
})

/* ------------------------------------------------------------------------------------------ *
 * R-8 — dirty the state where the carryless baseline is discarded
 * ------------------------------------------------------------------------------------------ */

/**
 * A pre-CP sidecar: an ACTIVE post-management baseline with NO `overflowReasoningCarry`. Written
 * by hand deliberately and legitimately — this is exactly a shape the current build never
 * produces, which is why restore has a discard branch for it at all.
 */
async function writeCarrylessSidecar(sessionId: string, carry?: number): Promise<string> {
    const path = getSessionFilePath(sessionId)
    await fs.mkdir(dirname(path), { recursive: true })
    const baseline: Record<string, unknown> = {
        active: true,
        baselineCount: 40_000,
        baselineUsagePct: 20,
        anchorMessageId: "msg_anchor0001",
        anchorCreatedAt: 1_700_000_000_000,
    }
    if (carry !== undefined) baseline.overflowReasoningCarry = carry
    await fs.writeFile(
        path,
        JSON.stringify({
            persistedVersion: 6,
            compressionOmissionAuthority: "journal",
            legacyCompressedMessageIds: [],
            stats: { manageTokenCounter: 0, totalManageTokens: 0 },
            manage: { toolIds: [], revisions: {}, regionEvidence: {}, regionRevisions: {} },
            contextAwareness: { postManagementBaseline: baseline },
        }),
        "utf8",
    )
    return path
}

describe("CP-ctx-056 R-8 — a discarded carryless baseline dirties the state", () => {
    it("discards the baseline AND marks persistence pending", async () => {
        const id = `cp056-r8-${process.pid}-${Date.now()}`
        await writeCarrylessSidecar(id)
        const state = createSessionState()
        await restoreFromPersistence(state, id, noopLogger, [])

        // PREMISE: the branch under test really ran — the baseline was eligible and discarded.
        assert.equal(
            state.contextAwareness.postManagementBaseline,
            null,
            "PREMISE: the carryless baseline was discarded",
        )
        // THE REPAIR. Without it the discard was a decision about disk that never reached disk,
        // so the stale baseline was re-read and re-discarded on every subsequent resume.
        assert.equal(state.persistPending, true, "the discard must dirty the state")
    })

    it("CONTROL: a valid carry restores the baseline and does NOT dirty on this account", async () => {
        const id = `cp056-r8-ok-${process.pid}-${Date.now()}`
        await writeCarrylessSidecar(id, 0)
        const state = createSessionState()
        await restoreFromPersistence(state, id, noopLogger, [])

        assert.ok(
            state.contextAwareness.postManagementBaseline?.active,
            "CONTROL: a carry-bearing baseline restores rather than being discarded",
        )
        assert.equal(
            state.persistPending,
            false,
            "the healthy path must not dirty — a flag alone does not prove disk needs correcting",
        )
    })

    it("CONTROL: an absent baseline does not dirty merely because none exists", async () => {
        const id = `cp056-r8-none-${process.pid}-${Date.now()}`
        const path = getSessionFilePath(id)
        await fs.mkdir(dirname(path), { recursive: true })
        await fs.writeFile(
            path,
            JSON.stringify({
                persistedVersion: 6,
                compressionOmissionAuthority: "journal",
                legacyCompressedMessageIds: [],
                stats: { manageTokenCounter: 0, totalManageTokens: 0 },
                manage: { toolIds: [], revisions: {}, regionEvidence: {}, regionRevisions: {} },
            }),
            "utf8",
        )
        const state = createSessionState()
        await restoreFromPersistence(state, id, noopLogger, [])
        assert.equal(state.contextAwareness.postManagementBaseline, null)
        assert.equal(state.persistPending, false)
    })
})

/* ------------------------------------------------------------------------------------------ *
 * R-3 ON COLD LOAD - the refusal a user actually meets, and the path it tells them to restore
 *
 * The in-memory cases above drive `decodeLegacySessionBytes` directly with a real path argument.
 * That is not the path a user reaches: `loadSessionState` routes any non-v7 sidecar through
 * `CandidateSidecarTransaction`, whose inner decode passes the LABEL "original-sidecar" where a
 * path belongs. `PersistedStateError` bakes that argument into its recovery sentence at
 * construction, so before the outer loader bound the real path this refusal told the user to
 * "restore the verified backup of original-sidecar" - a file that does not exist. These
 * validators trade availability for integrity, so the recovery instruction IS the route back.
 * ------------------------------------------------------------------------------------------ */
describe("CP-ctx-056 R-3 - a malformed pre-v6 sidecar is refused through the real loader", () => {
    const writeSidecar = async (sessionId: string, envelope: unknown): Promise<{ path: string; bytes: Buffer }> => {
        const path = getSessionFilePath(sessionId)
        await fs.mkdir(dirname(path), { recursive: true })
        const bytes = Buffer.from(JSON.stringify(envelope), "utf8")
        await fs.writeFile(path, bytes)
        return { path, bytes }
    }

    it("refuses on cold load, names the exact field, and names the REAL sidecar path", async () => {
        const sessionId = `ses_cp056_coldload_bad_${process.pid}`
        const { path, bytes } = await writeSidecar(
            sessionId,
            legacyEnvelope({
                compressSummaries: [
                    { anchorMessageId: "msg_a", summary: "kept" },
                    { anchorMessageId: 7, summary: "s" },
                ],
            }),
        )

        await assert.rejects(
            () => loadSessionState(sessionId, noopLogger, []),
            (error: any) => {
                assert.ok(error instanceof PersistedStateError, "refused as a persisted-state error")
                assert.ok(
                    /compressSummaries\[1\]\.anchorMessageId/.test(error.message),
                    `names the offending field: ${error.message}`,
                )
                assert.ok(
                    error.message.includes(path),
                    `names the real sidecar path: ${error.message}`,
                )
                assert.doesNotMatch(
                    error.message,
                    /injected-sidecar|original-sidecar/,
                    "no synthetic label reaches the user",
                )
                return true
            },
        )

        // The refusal trades availability for integrity, so the bytes it refused must still be
        // there to restore: no truncation, no rewrite, no publication of a repaired form.
        assert.deepEqual(await fs.readFile(path), bytes, "the original bytes are untouched")
    })

    it("CONTROL: the same envelope with VALID summaries is not refused for its summaries", async () => {
        // Without this the case above could pass because the envelope is unloadable for some
        // other reason, which would make the field assertion above accidental.
        const sessionId = `ses_cp056_coldload_ok_${process.pid}`
        const { path, bytes } = await writeSidecar(
            sessionId,
            legacyEnvelope({
                compressSummaries: [{ anchorMessageId: "msg_a", summary: "kept" }],
            }),
        )
        try {
            await loadSessionState(sessionId, noopLogger, [])
        } catch (error: any) {
            assert.doesNotMatch(
                String(error?.message ?? ""),
                /compressSummaries/,
                "a valid summary collection is never the reason",
            )
        }
        assert.deepEqual(await fs.readFile(path), bytes, "the loader did not rewrite the sidecar")
    })
})

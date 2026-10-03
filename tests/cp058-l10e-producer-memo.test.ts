/**
 * CP-ctx-058 L10e item 2 — the first-reading memo is filled by its PRODUCER, and only there.
 *
 * WHAT L10d LEFT, AND WHY IT IS THE MAJORITY CASE. L10d added `state.firstReadingIdentityMemo`
 * and filled it at the CONSUMER — `firstReadingSharesBasis`, on the first attribution that
 * succeeded. It recorded the residual honestly and set its own reversal condition: *"a session
 * whose FIRST topology render falls after step 32 is NOT repaired … Reversible by evidence that
 * sessions first rendering after step 32 are common."*
 *
 * The audit measured it. Under the configuration that actually runs (`topologyAtCheckpoint`
 * unset → code default `false`, so topology builds only during a management phase), across 371
 * production sessions: 140 render topology at all, and **79 of them — 56.4% — first render after
 * step 32**, median first render at step 38. The consumer is first reached, in the median
 * session, six steps after the record it needs has been evicted. The condition fired.
 *
 * THE FIX IS A SINGLE WRITER AT THE PRODUCER. `createReadingProvenanceHandler` runs on every
 * `chat.params` with no phase gate, so it sees the first record at the moment it is written. The
 * consult is unchanged in shape — absence only, keyed by message id, last in precedence — and the
 * consumer's write is REMOVED, which also retires the ungated `fromBinding` fill the audit raised
 * as F-3: a binding-derived attribution can no longer be pinned for the session.
 *
 * WHAT EACH LEAF DISCRIMINATES, stated because this project has paid for assertions that could
 * not fail:
 *
 *   §A  FIXTURE GUARD — the producer really fills, before any render exists to have done it.
 *   §B  THE DISCRIMINATOR — the measured production shape: NO render before the cap, first render
 *       at step 38. This is the leaf that dies at `69b0788`.
 *   §C  the boundary either side of the cap, so the repair is not an off-by-one somewhere else.
 *   §D  ONE WRITER — the consumer must not write, which is what makes the producer's rule the
 *       whole rule rather than a second source free to disagree.
 *   §E  INERTNESS — where the first record is not the first reading, the memo must answer for
 *       nothing. This is the safety argument that lets a producer-side rule be sound at all.
 *   §F  a filled memo never answers over a PRESENT recorded conflict (the `has` gate).
 *   §G  …and the producer RETRACTS it, so an evicted conflict is not resurrected either.
 *   §H  the memo's alias is corroborated, so relocation did not widen what it answers for.
 *   §I  it is still process-only, asserted against the real snapshot writer with a control.
 *
 * FIXTURE NOTE. The small helpers below mirror `cp058-l10d-first-reading-memo.test.ts`'s rather
 * than being shared with it. That file is landed and its fixtures are shaped for its own subject;
 * refactoring it for DRY would be churn on a commit this landing has no reason to touch, and two
 * independent fixtures that agree are better evidence than one both files depend on.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { checkSession, createSessionState } from "../lib/state/state.js"
import { analyzeTokens } from "../lib/commands/context.js"
import { FIXED_TIER_CAUSES } from "../lib/messages/context-observation.js"
import { MAX_ORDINARY_REQUEST_OBSERVATIONS } from "../lib/state/reading-provenance.js"
import { snapshotPersistedSessionState } from "../lib/state/persistence.js"
import {
    INJECTED_OPUS_IDENTITY,
    injectedModernRegistry,
} from "./cp058-injected-modern-registry.js"
import {
    establishTestOrdinaryEpoch,
    observeTestReadingRequest,
} from "./ordinary-epoch-fixture.js"
import { buildTopologyView } from "../lib/messages/topology-adapter.js"
import { buildManagementActiveView } from "../lib/messages/target-classification.js"

const FIRST = "a1"

/** The adapter input, with `countText` OMITTED so the production counter path is exercised. */
function adapterInput(state: any, messages: any[]): any {
    state.managementListInitialized = true
    messages.forEach((m, i) => {
        const ref = `msg${String(i).padStart(4, "0")}`
        state.messageRefs.byRef.set(ref, m.info.id)
        state.messageRefs.byRawId.set(m.info.id, ref)
    })
    return {
        state,
        presented: messages,
        raw: messages,
        activeTable: buildManagementActiveView(state, messages, []),
        activeBlocks: new Map(),
        callbacks: [],
        regionActive: new Map(),
        enabled: { prune: true, distill: true },
        protectedTools: ["task", "write", "edit", "question"],
        toolStepByPart: new Map(),
        omitBodyProtected: false,
    }
}

function assistantReading(id: string, identity = INJECTED_OPUS_IDENTITY): any {
    return {
        info: {
            id,
            sessionID: "ses_t",
            role: "assistant",
            time: { created: 200 },
            providerID: identity.providerId,
            modelID: identity.modelId,
            tokens: { input: 52_000, output: 100, cache: { read: 0, write: 0 } },
        },
        parts: [
            { id: `${id}t`, type: "text", messageID: id, sessionID: "ses_t", text: "reply" },
            { type: "step-finish", id: `sf-${id}`, messageID: id, sessionID: "ses_t" },
        ],
    }
}

function conversation(firstReadingId: string = FIRST, identity = INJECTED_OPUS_IDENTITY): any[] {
    return [
        {
            info: { id: "u1", sessionID: "ses_t", role: "user", time: { created: 100 } },
            parts: [
                { id: "u1a", type: "text", messageID: "u1", sessionID: "ses_t", text: "OPENING" },
            ],
        },
        assistantReading(firstReadingId, identity),
    ]
}

/**
 * A live Opus session with no `acceptedReadingBinding`, so the OBSERVATION path is isolated —
 * with a binding installed, it would answer for the first reading and the fixture would stop
 * measuring what this landing changes.
 */
async function opusSession(): Promise<{ state: any; messages: any[] }> {
    const { registry } = await injectedModernRegistry()
    const state: any = createSessionState(registry)
    state.sessionId = "ses_t"
    establishTestOrdinaryEpoch(state, INJECTED_OPUS_IDENTITY as any)
    state.modelLimitsFor = { ...INJECTED_OPUS_IDENTITY }
    assert.equal(
        state.acceptedReadingBinding,
        null,
        "fixture: this fixture must isolate the OBSERVATION path — a binding would answer instead",
    )
    return { state, messages: conversation() }
}

/** Consume the cap through the REAL `chat.params` hook, one distinct message id per step. */
async function driveSteps(state: any, count: number, from = 0): Promise<void> {
    for (let i = 0; i < count; i++) {
        await observeTestReadingRequest(state, `later-${from + i}`, INJECTED_OPUS_IDENTITY as any)
    }
}

const numeric = /^fixed\s+~\d/m
const withheld = /^fixed\s+unavailable/m

describe("CP-ctx-058 L10e §A — the producer fills, with no render involved", () => {
    it("FIXTURE GUARD: the memo is captured by `chat.params` itself", async () => {
        const { state } = await opusSession()
        assert.equal(state.firstReadingIdentityMemo, null, "fixture: nothing captured yet")

        await observeTestReadingRequest(state, FIRST, INJECTED_OPUS_IDENTITY as any)

        // No topology has been built, so nothing but the producer can have written this.
        assert.deepEqual(
            state.firstReadingIdentityMemo,
            { messageId: FIRST, identity: { ...INJECTED_OPUS_IDENTITY } },
            "the first record the store holds must be memoised where it is recorded",
        )
    })
})

describe("CP-ctx-058 L10e §B — THE DISCRIMINATOR: the measured production shape", () => {
    it("a session whose FIRST render falls at step 38 still carries a count", async () => {
        const { state, messages } = await opusSession()
        await observeTestReadingRequest(state, FIRST, INJECTED_OPUS_IDENTITY as any)

        // THE POINT OF THIS LEAF: no render before the cap. L10d's repair depended on one, and
        // the audit measured that the median rendering session has none until step 38.
        await driveSteps(state, 37)
        assert.equal(
            state.ordinaryRequestObservations.has(FIRST),
            false,
            "premise: by step 38 the first reading's record is long evicted",
        )
        assert.equal(
            state.ordinaryRequestObservations.size,
            MAX_ORDINARY_REQUEST_OBSERVATIONS,
            "premise: the store is at its cap, so nothing but the memo can answer",
        )

        // ASSERTS A PRESENT COUNT, never an absent cause — an absence assertion passes just as
        // happily against a block that failed to render at all.
        assert.match(
            buildTopologyView(adapterInput(state, messages)).block,
            numeric,
            "the tier must derive on a first render that happens after the cap",
        )
        assert.equal(
            (analyzeTokens(state, messages) as any).splitUnavailable,
            null,
            "the second consumer of the same gate must be repaired with it",
        )
    })
})

describe("CP-ctx-058 L10e §C — the boundary either side of the cap", () => {
    it("steps 32 and 33 both carry a count, with no render in between", async () => {
        for (const extra of [MAX_ORDINARY_REQUEST_OBSERVATIONS - 1, MAX_ORDINARY_REQUEST_OBSERVATIONS]) {
            const { state, messages } = await opusSession()
            await observeTestReadingRequest(state, FIRST, INJECTED_OPUS_IDENTITY as any)
            await driveSteps(state, extra)

            assert.match(
                buildTopologyView(adapterInput(state, messages)).block,
                numeric,
                `the tier must derive with ${extra + 1} distinct preparations recorded`,
            )
        }
    })
})

describe("CP-ctx-058 L10e §D — ONE WRITER", () => {
    it("the consult never writes: a memo naming another message is not re-pointed", async () => {
        const { state, messages } = await opusSession()
        // A record exists BEFORE the first reading's, so the producer's rule memoises that one and
        // the first reading's own record is an ordinary later entry.
        await observeTestReadingRequest(state, "earlier-0", INJECTED_OPUS_IDENTITY as any)
        await observeTestReadingRequest(state, FIRST, INJECTED_OPUS_IDENTITY as any)
        assert.equal(state.firstReadingIdentityMemo.messageId, "earlier-0", "fixture premise")

        // The live path answers here — the record is present — so a consumer that wrote would
        // re-point the slot at `a1`. It must not.
        assert.match(
            buildTopologyView(adapterInput(state, messages)).block,
            numeric,
            "premise: the LIVE record must answer, or nothing would have been written anyway",
        )
        assert.equal(
            state.firstReadingIdentityMemo.messageId,
            "earlier-0",
            "the gate is a pure question again — a second writer is a second rule free to disagree",
        )
    })
})

describe("CP-ctx-058 L10e §E — INERTNESS: the producer's rule is safe because a miss answers nothing", () => {
    it("a first reading that predates every record stays withheld, never guessed", async () => {
        // The provenance-gap population: a cold resume, a fork, or an inherited prefix, where the
        // session's first reading was produced before this process recorded anything. The memo
        // names whatever the store recorded first, which is NOT the first reading — so it must
        // fail to match and leave the live path's `unknown` standing.
        const { state, messages } = await opusSession()
        await driveSteps(state, MAX_ORDINARY_REQUEST_OBSERVATIONS + 1)

        assert.notEqual(state.firstReadingIdentityMemo, null, "premise: the producer did memoise")
        assert.notEqual(
            state.firstReadingIdentityMemo.messageId,
            FIRST,
            "premise: and it memoised a message that is NOT the first reading",
        )

        assert.match(
            buildTopologyView(adapterInput(state, messages)).block,
            withheld,
            "a memo that names another message must answer for nothing at all",
        )
        assert.equal(
            (analyzeTokens(state, messages) as any).splitUnavailable,
            FIXED_TIER_CAUSES.endpointIdentityUnknown,
            "and the diagnosis must be ABSENT EVIDENCE, never a mismatch finding",
        )
    })
})

describe("CP-ctx-058 L10e §F — a PRESENT recorded conflict is never answered by the slot", () => {
    it("the `has` gate refuses even with the slot filled for that exact message", async () => {
        // The brief's case (d), constructed DIRECTLY rather than through the producer, because
        // the producer now retracts the slot on conflict (§G). Filling it here bypasses that
        // retraction on purpose: the `has(id)` gate must be sufficient ON ITS OWN, so that a slot
        // arriving from any future source still cannot answer over a recorded finding.
        const { state, messages } = await opusSession()
        await observeTestReadingRequest(state, FIRST, INJECTED_OPUS_IDENTITY as any)
        await observeTestReadingRequest(state, FIRST, {
            providerId: "openai",
            modelId: "gpt-6-astra",
            apiModelId: "gpt-6-astra",
        } as any)
        assert.equal(
            state.ordinaryRequestObservations.get(FIRST),
            null,
            "fixture: the handler recorded a CONFLICT, not a second observation",
        )
        assert.equal(
            state.ordinaryRequestObservations.has(FIRST),
            true,
            "fixture: a conflict is PRESENT-and-null — that is what distinguishes it from eviction",
        )

        state.firstReadingIdentityMemo = {
            messageId: FIRST,
            identity: { ...INJECTED_OPUS_IDENTITY },
        }

        assert.match(
            buildTopologyView(adapterInput(state, messages)).block,
            withheld,
            "gating on the falsy VALUE instead of on `has` would convert a deliberate refusal " +
                "into an attribution — a semantic change wearing a bug fix's clothes",
        )
        assert.equal(
            (analyzeTokens(state, messages) as any).splitUnavailable,
            FIXED_TIER_CAUSES.endpointIdentityUnknown,
        )
    })
})

describe("CP-ctx-058 L10e §G — the producer RETRACTS on conflict, so eviction cannot resurrect it", () => {
    it("a conflicted first reading stays unattributed after its record is evicted", async () => {
        // The audit's F-4, which producer-fill makes REACHABLE rather than theoretical: the slot
        // is now filled by the first preparation, so a later retry that disagrees arrives after
        // it. The `has` gate holds only while the conflict record survives — and that record is
        // itself evictable. Without the retraction, the slot would then answer with the identity
        // of one preparation for a reading whose own retries could not agree on the model.
        const { state, messages } = await opusSession()
        await observeTestReadingRequest(state, FIRST, INJECTED_OPUS_IDENTITY as any)
        assert.notEqual(state.firstReadingIdentityMemo, null, "premise: filled before the retry")

        await observeTestReadingRequest(state, FIRST, {
            providerId: "openai",
            modelId: "gpt-6-astra",
            apiModelId: "gpt-6-astra",
        } as any)
        assert.equal(
            state.firstReadingIdentityMemo,
            null,
            "the producer must retract the slot it wrote when that message's retries disagree",
        )

        // Drive the conflict record itself out of the store: the gate that refused above is gone.
        await driveSteps(state, MAX_ORDINARY_REQUEST_OBSERVATIONS)
        assert.equal(
            state.ordinaryRequestObservations.has(FIRST),
            false,
            "premise: the CONFLICT RECORD is now evicted, so only the slot could answer",
        )

        assert.match(
            buildTopologyView(adapterInput(state, messages)).block,
            withheld,
            "an evicted conflict must not become an attribution",
        )
    })
})

describe("CP-ctx-058 L10e §H — the memo's alias is corroborated", () => {
    it("a slot whose provider/model disagrees with the first reading does not answer", async () => {
        // The memo now carries RAW preparation evidence rather than an identity this gate already
        // accepted, so it is corroborated against the message's own alias exactly as the `observed`
        // arm is. Without this the relocation would widen what the slot answers for: it could
        // answer where the live record would have fallen through.
        const { state } = await opusSession()
        await observeTestReadingRequest(state, FIRST, INJECTED_OPUS_IDENTITY as any)
        await driveSteps(state, MAX_ORDINARY_REQUEST_OBSERVATIONS)

        const foreign = conversation(FIRST, {
            providerId: "openai",
            modelId: "gpt-6-astra",
            apiModelId: "gpt-6-astra",
        } as any)

        assert.match(
            buildTopologyView(adapterInput(state, foreign)).block,
            withheld,
            "the slot must stand in for the evicted RECORD, which required the alias to agree",
        )
    })
})

describe("CP-ctx-058 L10e §I — still process-only", () => {
    it("the slot never reaches the sidecar, with a firing positive control", async () => {
        const { state } = await opusSession()
        await observeTestReadingRequest(state, FIRST, INJECTED_OPUS_IDENTITY as any)
        assert.notEqual(
            state.firstReadingIdentityMemo,
            null,
            "premise: the slot must be POPULATED, or its absence downstream proves nothing",
        )

        const written = JSON.stringify(snapshotPersistedSessionState(state))

        // POSITIVE CONTROL FIRST — a field that IS persisted, so the absence below is a
        // measurement rather than a probe pointed at nothing.
        assert.match(
            written,
            /ordinaryCounterEpoch/,
            "control: the writer must be producing real persisted content",
        )
        assert.doesNotMatch(
            written,
            /firstReadingIdentityMemo/,
            "the slot is reconstructed evidence about a live process and must not be persisted",
        )
        // The KEY-NAME check above can only catch the field arriving under its own name, so the
        // shape is pinned too: `cp058-persisted-populations.test.ts` diffs this writer's whole key
        // set against the `54a33bc` writer, which is what would catch it arriving under another.
        assert.equal(
            Object.prototype.hasOwnProperty.call(
                JSON.parse(written).session ?? {},
                "firstReadingIdentityMemo",
            ),
            false,
            "nor under the session sub-object the sidecar actually carries",
        )
    })
})

describe("CP-ctx-058 L10e §J — compaction clears the slot with the store", () => {
    /** OpenCode's native compaction, completed (CP-ctx-068 R3 step 1): the compaction user
     *  message and the finished assistant summary `checkSession` detects. */
    function compactionMarker(created: number): any[] {
        return [
            { info: { id: `cmp-${created}`, sessionID: "ses_t", role: "user", time: { created: created - 1 } },
                parts: [{ id: `cmp-part-${created}`, type: "compaction", auto: false }] },
            { info: { id: `sum-${created}`, sessionID: "ses_t", role: "assistant", summary: true, finish: "stop",
                parentID: `cmp-${created}`, time: { created } }, parts: [] },
        ]
    }

    const quietLogger: any = { debug() {}, info() {}, warn() {}, error() {}, forSession() { return quietLogger } }

    it("the REAL compaction path empties the store and the slot together", async () => {
        const { state, messages } = await opusSession()
        await observeTestReadingRequest(state, FIRST, INJECTED_OPUS_IDENTITY as any)
        assert.notEqual(
            state.firstReadingIdentityMemo,
            null,
            "premise: the slot must be populated before a clear can be shown to remove it",
        )

        // Driven through `checkSession`, the production entry, rather than by calling
        // `resetOnCompaction` directly — a direct call would prove the function clears the slot
        // without proving compaction reaches that function.
        await checkSession(state, quietLogger, [...messages, ...compactionMarker(9_000_000_000_000)])

        assert.equal(
            state.ordinaryRequestObservations.size,
            0,
            "premise: compaction must have emptied the store this slot stands in for",
        )
        assert.equal(
            state.firstReadingIdentityMemo,
            null,
            "L10d left this site alone on an inertness argument that rests on the host giving " +
                "the first reading a new message id — a claim ICM does not control. Clearing " +
                "removes the inference; without it a deliberate clear leaves evidence behind.",
        )
    })

    it("THE CONSEQUENCE: the tier stops answering from evidence compaction discarded", async () => {
        const { state, messages } = await opusSession()
        await observeTestReadingRequest(state, FIRST, INJECTED_OPUS_IDENTITY as any)
        assert.match(
            buildTopologyView(adapterInput(state, messages)).block,
            numeric,
            "premise: the tier must derive BEFORE compaction, or its silence after proves nothing",
        )

        await checkSession(state, quietLogger, [...messages, ...compactionMarker(9_000_000_000_000)])

        // The discriminator. Without the clear the store is empty — so `!has(id)` is true — and
        // the slot answers unopposed, which is the measured defect: a figure derived from
        // evidence the reset deliberately threw away.
        assert.match(
            buildTopologyView(adapterInput(state, messages)).block,
            withheld,
            "after a deliberate clear there is no evidence left for the tier to rest on",
        )
    })

    it("and the producer re-establishes it for whatever opening the session now has", async () => {
        // The clear is not a permanent loss of the repair: the store is empty, so the next
        // `chat.params` takes the producer's first-record branch again and the post-compaction
        // conversation gets its OWN memo rather than inheriting the pre-compaction one.
        const { state, messages } = await opusSession()
        await observeTestReadingRequest(state, FIRST, INJECTED_OPUS_IDENTITY as any)
        await checkSession(state, quietLogger, [...messages, ...compactionMarker(9_000_000_000_000)])
        assert.equal(state.firstReadingIdentityMemo, null, "premise: cleared")

        await observeTestReadingRequest(state, "post-compaction-1", INJECTED_OPUS_IDENTITY as any)

        assert.deepEqual(
            state.firstReadingIdentityMemo,
            { messageId: "post-compaction-1", identity: { ...INJECTED_OPUS_IDENTITY } },
            "the slot follows the store: emptied, then re-established from its next first record",
        )
    })
})

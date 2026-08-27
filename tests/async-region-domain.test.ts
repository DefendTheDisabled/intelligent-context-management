import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import {
    asyncRegionKey,
    classifyAsyncCallbacks,
    classifyAsyncRegionOperation,
    evidenceTargetAgrees,
    getActiveRegionBody,
    getActiveRegionPartText,
    getManageableRegionBody,
    materializeActiveAsyncRegion,
    resolveAsyncRegion,
    type ActiveAsyncRegion,
    type AsyncRegionRequest,
    type AsyncRegionRevision,
    type AsyncRegionTarget,
    type AsyncRegionTargetEvidence,
    type AsyncRegionWithholdingView,
    type CooperativePluginWitness,
    type PersistenceMembershipEvidence,
} from "../lib/messages/async-task-return.js"

// ================================================================================
// CP-040 lane B1 - the sibling async-region domain.
//
// SCOPE OF THIS FILE: the class-local target, durable key, and integrity evidence
// (this section), and the resolver / materializer / operation matrix (below).
// Routing region refs into prune, extract-distill, the list, the grant and the
// queue is lane B2's - nothing here is wired to a consumer, and asserting that it
// were would certify a capability that does not exist yet.
// ================================================================================

const target = (
    parentMessageId: string,
    partId: string,
    region: AsyncRegionTarget["region"],
): AsyncRegionTarget => ({ kind: "async-task-return-region", parentMessageId, partId, region })

const witnessFor = (parentMessageId: string, partId: string): CooperativePluginWitness => ({
    parentSessionId: "ses_parent",
    parentMessageId,
    partId,
    childSessionId: "ses_child",
    sourceTaskCallId: "call_abc123",
    canonicalTextSha256: "0".repeat(64),
    pairing: "one-to-one",
    trustBoundary: "cooperative-plugin",
})

const evidenceFor = (
    t: AsyncRegionTarget,
    witness: CooperativePluginWitness = witnessFor(t.parentMessageId, t.partId),
): AsyncRegionTargetEvidence => ({ target: t, witness, sourceDescription: "run the audit" })

describe("CP-040 §3.4 — the class-local durable region key", () => {
    it("is deterministic, or no stored revision is ever readable back", () => {
        // POSITIVE CONTROL FIRST, because every injectivity assertion below is a `notEqual`,
        // and a constructor returning a fresh unique string per call would satisfy all of them
        // while indexing nothing. This is the assertion that fails if it did.
        assert.equal(
            asyncRegionKey(target("msg_a", "prt_a", "task_result")),
            asyncRegionKey(target("msg_a", "prt_a", "task_result")),
        )
    })

    it("separates every component, including the one uniqueness does not currently need", () => {
        const keys = [
            asyncRegionKey(target("msg_a", "prt_a", "task_result")),
            asyncRegionKey(target("msg_a", "prt_a", "task_error")), // same part, other region
            asyncRegionKey(target("msg_a", "prt_b", "task_result")), // same message, other part
            asyncRegionKey(target("msg_b", "prt_a", "task_result")), // other message, same part id
        ]
        assert.equal(new Set(keys).size, keys.length, "two distinct regions share one journal key")

        // The same instrument on a genuine duplicate, so the result above is discrimination
        // rather than a set that never collides because the values are unique by construction.
        assert.equal(new Set([...keys, keys[0]]).size, keys.length)
    })

    it("stays injective over colon-bearing host IDs — by escaping, not by a length prefix", () => {
        // THE SAME ADVERSARIAL PAIR THAT BROKE `regionGrantKey`, run through this key instead.
        // The premise that made a bare `:` join look safe - "host identifiers are colon-free" -
        // is false at its source: `generateID` validates a caller-supplied ID on
        // `startsWith(prefix)` ALONE and returns it unchanged, with no charset constraint
        // (`packages/core/src/id/id.ts:24-33`). Both IDs below pass host validation.
        //
        // This key needs no length prefix and must not acquire one: `stableCanonicalJson`
        // encodes each element with `JSON.stringify`, which QUOTES AND ESCAPES it, so the field
        // boundary cannot be moved by a field's own content. Two keys, two mechanisms - the
        // assertion pins the property rather than the mechanism.
        assert.notEqual(
            asyncRegionKey(target("msg_a", "prt_x:prt_y", "task_result")),
            asyncRegionKey(target("msg_a:prt_x", "prt_y", "task_result")),
            "two distinct regions share one journal key — revisions apply to the wrong body",
        )

        // A field whose text imitates the ENCODING itself, which is the shape that defeats a
        // hand-rolled join. A quote and a backslash are the two characters JSON escaping exists
        // for; if the encoder were `String()` or a template literal these would collapse.
        assert.notEqual(
            asyncRegionKey(target('msg_a","prt_b', "prt_c", "task_result")),
            asyncRegionKey(target("msg_a", 'prt_b","prt_c', "task_result")),
        )
        assert.notEqual(
            asyncRegionKey(target("msg_a\\", "prt_b", "task_result")),
            asyncRegionKey(target("msg_a", "\\prt_b", "task_result")),
        )
    })

    it("carries the class discriminant, so no other class can mint an equal key", () => {
        // The key opens with its own `kind`. A sibling class added later under §0.5's framework
        // gets its own discriminant for free rather than needing a namespace convention agreed
        // across files - which is the failure mode the promotion grant's three prefixes have to
        // manage by co-homing.
        assert.match(asyncRegionKey(target("msg_a", "prt_a", "task_result")), /^\["async-task-return-region"/)
    })
})

describe("CP-040 §3.5.1 — target identity versus correlation proof", () => {
    it("accepts evidence whose two field sets agree", () => {
        assert.equal(evidenceTargetAgrees(evidenceFor(target("msg_a", "prt_a", "task_result"))), true)
    })

    it("rejects divergence in either field, not just the first", () => {
        // The duplicate fields serve DIFFERENT schemas - target identity versus correlation
        // proof - and may never diverge. Checking only `parentMessageId` would pass a record
        // whose witness proves a different PART of the right message, which is precisely a
        // revision applied to the wrong body inside the right callback.
        const t = target("msg_a", "prt_a", "task_result")
        assert.equal(evidenceTargetAgrees(evidenceFor(t, witnessFor("msg_OTHER", "prt_a"))), false)
        assert.equal(evidenceTargetAgrees(evidenceFor(t, witnessFor("msg_a", "prt_OTHER"))), false)
    })
})

// ================================================================================
// RESOLVER / MATERIALIZER / MATRIX
//
// 13.2 binds the byte-level half: every envelope below is REAL RENDERED BYTES from
// tests/fixtures/opencode-task-return-envelopes.json, captured by executing
// OpenCode's own session/task-return.ts. A template transcribed from the CP would
// pass against another transcription while both were wrong together - which is
// exactly how the pre-Revision-8 classifier came to match nothing.
// ================================================================================

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURE = JSON.parse(readFileSync(join(HERE, "fixtures", "opencode-task-return-envelopes.json"), "utf8"))
const CHILD: string = FIXTURE.childSessionId
const PARENT = "ses_parent00000000000000000000000000"

const bytes = (name: string): string => {
    const found = FIXTURE.cases.find((c: any) => c.name === name)
    assert.ok(found, `fixture case "${name}" is missing - regenerate the capture`)
    return found.text
}

let seq = 0
const nextPartId = () => `prt_region${String(++seq).padStart(20, "0")}`

const callbackMessage = (text: string, over: { extraParts?: any[] } = {}): any => ({
    info: {
        id: `msg_callback${String(++seq).padStart(18, "0")}`,
        role: "user",
        sessionID: PARENT,
        time: { created: 1_756_000_100_000 },
    },
    parts: [{ id: nextPartId(), type: "text", synthetic: true, text }, ...(over.extraParts ?? [])],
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
                metadata: { background: true, sessionId: CHILD, jobId: CHILD, parentSessionId: PARENT },
                output: bytes("running.started"),
            },
        },
    ],
})

const humanMessage = (text: string): any => ({
    info: { id: `msg_human${String(++seq).padStart(21, "0")}`, role: "user", sessionID: PARENT, time: { created: 1 } },
    parts: [{ id: nextPartId(), type: "text", text }],
})

/** Always-true membership. Named so a reader sees it is a TEST double, not a real gate. */
const recordedAlways: PersistenceMembershipEvidence = { hostRecorded: () => true }
const recordedNever: PersistenceMembershipEvidence = { hostRecorded: () => false }

const noWithholding: AsyncRegionWithholdingView = {
    withheldRegionKeys: new Set(),
    storageOnlyRegionKeys: new Set(),
}

/** `commitSurvives` takes this as a parameter; a deterministic join is sufficient here. */
const fingerprintOrderedPartIds = (partIds: readonly string[]): string => partIds.join("|")

const request = (region: AsyncRegionRequest["region"], ref = "msg0002-task_result"): AsyncRegionRequest => ({
    compoundRef: ref,
    region,
})

/** instruction, task start, callback - the standard shape a real async episode produces. */
const episode = (callbackText: string = bytes("completed.plain")) => {
    const messages = [humanMessage("THE ACTUAL INSTRUCTION"), taskStartMessage(), callbackMessage(callbackText)]
    return {
        messages,
        raw: buildRawMessageIndex(messages),
        classifications: classifyAsyncCallbacks(messages),
        callbackId: messages[2].info.id,
        callbackPartId: messages[2].parts[0].id,
        startMessageId: messages[1].info.id,
        startPartId: messages[1].parts[1].id,
        startCallId: messages[1].parts[1].callID,
    }
}

const resolveIn = (
    e: ReturnType<typeof episode>,
    over: {
        region?: AsyncRegionRequest["region"]
        rawMessageId?: string | undefined
        membership?: PersistenceMembershipEvidence
    } = {},
) =>
    resolveAsyncRegion({
        request: request(over.region ?? "task_result"),
        rawMessageId: "rawMessageId" in over ? over.rawMessageId : e.callbackId,
        raw: e.raw,
        classifications: e.classifications,
        membership: over.membership ?? recordedAlways,
        sourceDescription: "run the analysis",
    })

const materializeIn = (
    e: ReturnType<typeof episode>,
    over: {
        journal?: AsyncRegionRevision[]
        omittedMessageIds?: Set<string>
        withholding?: AsyncRegionWithholdingView
        nativeCompactedMessageIds?: Set<string>
    } = {},
): ActiveAsyncRegion =>
    materializeActiveAsyncRegion({
        resolution: resolveIn(e),
        journal: over.journal,
        raw: e.raw,
        compressionView: { omittedMessageIds: over.omittedMessageIds ?? new Set() },
        withholding: over.withholding ?? noWithholding,
        nativeCompactedMessageIds: over.nativeCompactedMessageIds ?? new Set(),
        fingerprintOrderedPartIds,
    })

/** A revision whose `tool-call` boundary points at a part that genuinely exists, so
 *  `commitSurvives` returns true for the reasons production would. */
const revisionOn = (
    e: ReturnType<typeof episode>,
    representation: AsyncRegionRevision["representation"],
): AsyncRegionRevision => ({
    representation,
    commit: { kind: "tool-call", messageId: e.startMessageId, partId: e.startPartId, callId: e.startCallId },
    authoredKey: {
        messageOrdinal: 1,
        messageCreatedAt: 1_756_000_050_000,
        messageId: e.startMessageId,
        partIndex: 1,
        partId: e.startPartId,
        callId: e.startCallId,
    },
    source: representation.kind === "prune" ? "prune" : "extract-distill",
})

describe("CP-040 §3.3/§3.4 — resolving a region ref to a structural target", () => {
    it("resolves a real classified callback, and prefix+body+suffix reconstruct the raw bytes", () => {
        const e = episode()
        const r = resolveIn(e)
        assert.equal(r.kind, "present")
        if (r.kind !== "present") return

        assert.deepEqual(r.target, {
            kind: "async-task-return-region",
            parentMessageId: e.callbackId,
            partId: e.callbackPartId,
            region: "task_result",
        })
        assert.equal(r.state, "completed")
        assert.equal(r.body, "Child answer body.")

        // THE SLICE IS EXHAUSTIVE, and that is what makes envelope preservation checkable at
        // every later stage: if the three parts did not recompose the raw text, some byte would
        // be silently dropped or duplicated by every materialization built on them.
        assert.equal(r.prefix + r.body + r.suffix, bytes("completed.plain"))
        assert.ok(r.prefix.endsWith("<task_result>\n"))
        assert.ok(r.suffix.startsWith("\n</task_result>"))
    })

    it("addresses the CALLBACK's own message and part — never the source Task's", () => {
        // The single most consequential constraint in the sibling design. Addressing by
        // `sourceTaskCallId` would alias the Task stub and the callback onto one target.
        const e = episode()
        const r = resolveIn(e)
        assert.equal(r.kind, "present")
        if (r.kind !== "present") return
        assert.notEqual(r.target.parentMessageId, e.startMessageId)
        assert.notEqual(r.target.partId, e.startPartId)
        // The source CallID is retained as correlation evidence, and ONLY there.
        assert.equal(r.evidence.witness.sourceTaskCallId, e.startCallId)
    })

    it("proves region membership separately from ref shape", () => {
        // `compoundRefFragmentKind` routes on SHAPE. A `completed` callback exposes only
        // `task_result`, so `task_error` is an ordinary unresolved ref rather than a special
        // case - which follows from state → tag not being a bijection, so the resolved STATE is
        // what a ref is checked against.
        const e = episode()
        const wrong = resolveIn(e, { region: "task_error" })
        assert.equal(wrong.kind, "absent")
        if (wrong.kind !== "absent") return
        assert.equal(wrong.reason, "missing-target")
        assert.equal(wrong.detail, "region-not-exposed")

        // POSITIVE CONTROL through the same instrument: the tag the envelope DOES expose
        // resolves. Without it, a resolver that rejected every region would pass the above.
        assert.equal(resolveIn(e, { region: "task_result" }).kind, "present")
    })

    it("fails closed on a region-SHAPED fragment the class never exposes", () => {
        // THE PROPERTY LANE B2 DEPENDS ON, pinned behaviourally rather than argued.
        //
        // `compoundRefFragmentKind` returns "region" for anything matching the region-tag
        // production - `msg0042-foo_bar` included. Narrowing that fragment to an
        // `AsyncCallbackRegionTag` is the caller's, and the unsafe narrowing is available: a
        // bare `fragment as AsyncCallbackRegionTag` compiles and would hand this resolver a tag
        // no envelope can expose. The cast below reproduces exactly that misuse.
        //
        // It fails closed because membership is proved against the CLASSIFICATION, so an
        // unexposed tag simply never equals the one the callback reports. That is why B1 adds no
        // dispatch wrapper to guard the narrowing: the guard would be redundant with the
        // membership proof, and a wrapper whose consumers do not exist yet would fix B2's
        // call-site shape before B2 knows it.
        const e = episode()
        const bogus = resolveAsyncRegion({
            request: { compoundRef: "msg0002-foo_bar", region: "foo_bar" as any },
            rawMessageId: e.callbackId,
            raw: e.raw,
            classifications: e.classifications,
            membership: recordedAlways,
        })
        assert.equal(bogus.kind, "absent")
        assert.equal(bogus.kind === "absent" && bogus.reason, "missing-target")
        assert.equal(bogus.kind === "absent" && bogus.detail, "region-not-exposed")
    })

    it("resolves task_error on an error envelope — the other side of the same gate", () => {
        const e = episode(bytes("error.E1_classified"))
        assert.equal(resolveIn(e, { region: "task_error" }).kind, "present")
        const wrong = resolveIn(e, { region: "task_result" })
        assert.equal(wrong.kind === "absent" && wrong.detail, "region-not-exposed")
    })

    it("consults the persistence-membership gate, and the gate can actually refuse", () => {
        // §3.1.2 rule 2. A request-only message is visible, tagged and counted, but NOT
        // addressable: a durable record keyed to it would dangle on the next request.
        const e = episode()
        const refused = resolveIn(e, { membership: recordedNever })
        assert.equal(refused.kind, "absent")
        if (refused.kind !== "absent") return
        assert.equal(refused.reason, "not-host-recorded")

        // Two-sided, because a resolver that ignored the parameter entirely would pass one half
        // of this pair whichever half were written alone.
        assert.equal(resolveIn(e, { membership: recordedAlways }).kind, "present")
    })

    it("maps each classifier outcome to a distinguishable absence", () => {
        const e = episode()

        // An unresolved message component - the ref named a message that is not in the view.
        const unresolved = resolveIn(e, { rawMessageId: undefined })
        assert.equal(unresolved.kind === "absent" && unresolved.reason, "missing-target")

        // A message in the view that is not a callback at all: the human instruction. Region
        // shape dispatched it here; membership refuses it.
        const notACallback = resolveAsyncRegion({
            request: request("task_result"),
            rawMessageId: e.messages[0].info.id,
            raw: e.raw,
            classifications: e.classifications,
            membership: recordedAlways,
        })
        assert.equal(notACallback.kind === "absent" && notACallback.reason, "uncorrelated")

        // THE DECLINE. A `cancelled` envelope carrying `task_prior_output` has two variable
        // holes and is declined rather than parsed. §10.3 requires it stay distinguishable from
        // an ordinary negative - it rides `detail`, which is what keeps the reason union at the
        // size §3.5.1 specifies instead of growing an arm per classifier outcome.
        const declined = episode(bytes("cancelled.prior"))
        const d = resolveIn(declined, { region: "task_error" })
        assert.equal(d.kind === "absent" && d.reason, "malformed")
        assert.equal(d.kind === "absent" && d.detail, "declined-prior-output")
    })

    it("fails closed when a second callback-shaped part makes the message ambiguous", () => {
        const e = {
            ...episode(),
        }
        const messages = [
            humanMessage("i"),
            taskStartMessage(),
            callbackMessage(bytes("completed.plain"), {
                extraParts: [{ id: nextPartId(), type: "text", synthetic: true, text: bytes("completed.plain") }],
            }),
        ]
        const amb = resolveAsyncRegion({
            request: request("task_result"),
            rawMessageId: messages[2].info.id,
            raw: buildRawMessageIndex(messages),
            classifications: classifyAsyncCallbacks(messages),
            membership: recordedAlways,
        })
        assert.equal(amb.kind === "absent" && amb.reason, "ambiguous")
        assert.equal(amb.kind === "absent" && amb.detail, "second-callback-part")
        void e
    })
})

describe("CP-040 §3.5.1 — materializing the complete canonical callback part", () => {
    it("returns raw when no revision survives, preserving the whole envelope", () => {
        const e = episode()
        const active = materializeIn(e)
        assert.equal(active.kind, "raw")
        assert.equal(getActiveRegionBody(active), "Child answer body.")
        assert.equal(getActiveRegionPartText(active), bytes("completed.plain"))
    })

    it("substitutes exactly one body and leaves every byte outside the tag alone", () => {
        const e = episode()
        const distilled = materializeIn(e, {
            journal: [revisionOn(e, { kind: "extract-distill", text: "REFINED" })],
        })
        assert.equal(distilled.kind, "journal-body")
        assert.equal(getActiveRegionBody(distilled), "REFINED")
        assert.equal(
            getActiveRegionPartText(distilled),
            bytes("completed.plain").replace("Child answer body.", "REFINED"),
        )

        // ENVELOPE-PRESERVING PRUNE: the tag and everything outside it remain; only the
        // interior becomes the stub, and the stub is CP-038's existing vocabulary rather than a
        // synonym minted for this class.
        const pruned = materializeIn(e, { journal: [revisionOn(e, { kind: "prune" })] })
        assert.equal(pruned.kind, "journal-prune")
        assert.equal(getActiveRegionBody(pruned), null)
        const text = getActiveRegionPartText(pruned) ?? ""
        assert.ok(text.startsWith('<task id="'))
        assert.ok(text.endsWith("\n</task_result>\n</task>"))
        assert.ok(text.includes("[Output removed"))
        assert.ok(!text.includes("Child answer body."))
    })

    it("takes the LATEST surviving revision, and skips one whose boundary is gone", () => {
        const e = episode()
        const stale: AsyncRegionRevision = {
            ...revisionOn(e, { kind: "extract-distill", text: "STALE" }),
            commit: { kind: "tool-call", messageId: "msg_vanished", partId: "prt_vanished", callId: "call_vanished" },
        }
        const live = revisionOn(e, { kind: "extract-distill", text: "LIVE" })

        assert.equal(getActiveRegionBody(materializeIn(e, { journal: [live, stale] })), "LIVE")
        // POSITIVE CONTROL: the same pair in the other order still yields the surviving one, so
        // the result above is survival filtering rather than "last element wins".
        assert.equal(getActiveRegionBody(materializeIn(e, { journal: [stale, live] })), "LIVE")
        // And a journal of ONLY dead boundaries falls back to raw, never to the dead text.
        assert.equal(materializeIn(e, { journal: [stale] }).kind, "raw")
    })

    // ── THE TWO-DIRECTION COMPRESSED-PARENT FALSIFIER (§3.5.1) ──────────────────────────────
    //
    // Lane B1's named obligation: "Pin callback-local compressed-parent semantics before any
    // consumer lands." The failure this forecloses is available and plausible - asking
    // `compressedParentCallIds.has(sourceTaskCallId)`. That index is populated only for located
    // TOOL occurrences whose own parent MessageID is omitted, so consulting it with the source
    // Task's CallID would make a still-present callback report bodyless the moment the agent
    // folded the STUB. A live body, silently unreachable, with no error anywhere.
    //
    // One direction alone cannot catch it: fold-the-callback passes under BOTH the right and the
    // wrong rule. Only the pair discriminates.
    it("stays addressable when the SOURCE TASK's message is folded", () => {
        const e = episode()
        const active = materializeIn(e, { omittedMessageIds: new Set([e.startMessageId]) })
        assert.equal(active.kind, "raw", "folding the Task stub blanked a live callback region")
        assert.equal(getActiveRegionBody(active), "Child answer body.")

        // Same, with a revision present: the journal path must survive stub folding too.
        const withJournal = materializeIn(e, {
            omittedMessageIds: new Set([e.startMessageId]),
            journal: [revisionOn(e, { kind: "extract-distill", text: "REFINED" })],
        })
        assert.equal(withJournal.kind, "journal-body")
    })

    it("becomes bodyless when the CALLBACK's own message is folded", () => {
        const e = episode()
        const active = materializeIn(e, { omittedMessageIds: new Set([e.callbackId]) })
        assert.equal(active.kind, "bodyless")
        assert.equal(active.kind === "bodyless" && active.reason, "callback-parent-omitted")

        // Compression visibility resolves BEFORE body operations, exactly as AM-5 orders it: an
        // omitted parent is bodyless even though a surviving revision exists.
        const withJournal = materializeIn(e, {
            omittedMessageIds: new Set([e.callbackId]),
            journal: [revisionOn(e, { kind: "extract-distill", text: "REFINED" })],
        })
        assert.equal(withJournal.kind === "bodyless" && withJournal.reason, "callback-parent-omitted")
    })

    it("reports the other three bodyless causes on their own keys", () => {
        const e = episode()
        const r = resolveIn(e)
        assert.equal(r.kind, "present")
        if (r.kind !== "present") return

        const withheld = materializeIn(e, {
            withholding: { withheldRegionKeys: new Set([r.key]), storageOnlyRegionKeys: new Set() },
        })
        assert.equal(withheld.kind === "bodyless" && withheld.reason, "overflow-withheld")

        const storage = materializeIn(e, {
            withholding: { withheldRegionKeys: new Set(), storageOnlyRegionKeys: new Set([r.key]) },
        })
        assert.equal(storage.kind === "bodyless" && storage.reason, "storage-only")

        // Native compaction is MESSAGE-level here because `compactedCallIds` is itself derived
        // from `isMessageCompacted(state, parent)` per CallID; the callback's equivalent is that
        // same predicate expressed as a MessageID set.
        const compacted = materializeIn(e, { nativeCompactedMessageIds: new Set([e.callbackId]) })
        assert.equal(compacted.kind === "bodyless" && compacted.reason, "native-compacted")

        // POSITIVE CONTROL: a withholding set keyed on a DIFFERENT region does not blank this
        // one, so the three assertions above are key-discriminating rather than set-nonempty.
        const other = asyncRegionKey({
            kind: "async-task-return-region",
            parentMessageId: "msg_other",
            partId: "prt_other",
            region: "task_result",
        })
        const untouched = materializeIn(e, {
            withholding: { withheldRegionKeys: new Set([other]), storageOnlyRegionKeys: new Set() },
        })
        assert.equal(untouched.kind, "raw")
    })

    it("carries an absent resolution straight through, detail intact", () => {
        const e = episode()
        const active = materializeActiveAsyncRegion({
            resolution: resolveIn(e, { region: "task_error" }),
            journal: undefined,
            raw: e.raw,
            compressionView: { omittedMessageIds: new Set() },
            withholding: noWithholding,
            nativeCompactedMessageIds: new Set(),
            fingerprintOrderedPartIds,
        })
        assert.equal(active.kind, "absent")
        assert.equal(active.kind === "absent" && active.detail, "region-not-exposed")
    })
})

describe("CP-040 §3.5.5 — the sibling operation matrix", () => {
    const e = episode()
    const raw = materializeIn(e)
    const body = materializeIn(e, { journal: [revisionOn(e, { kind: "extract-distill", text: "REFINED" })] })
    const pruned = materializeIn(e, { journal: [revisionOn(e, { kind: "prune" })] })
    const bodyless = materializeIn(e, { omittedMessageIds: new Set([e.callbackId]) })
    const gone = materializeActiveAsyncRegion({
        resolution: resolveIn(e, { rawMessageId: undefined }),
        journal: undefined,
        raw: e.raw,
        compressionView: { omittedMessageIds: new Set() },
        withholding: noWithholding,
        nativeCompactedMessageIds: new Set(),
        fingerprintOrderedPartIds,
    })

    it("is total — every form × every operation yields exactly one classification", () => {
        for (const active of [raw, body, pruned, bodyless, gone]) {
            for (const op of ["prune", "extract-distill"] as const) {
                const c = classifyAsyncRegionOperation(active, op)
                assert.ok(["supported", "idempotent", "reject"].includes(c.kind), `${active.kind}/${op}`)
            }
        }
    })

    it("supports both operations on raw and on an active refined body", () => {
        assert.deepEqual(classifyAsyncRegionOperation(raw, "prune"), { kind: "supported", transform: "stub" })
        assert.deepEqual(classifyAsyncRegionOperation(raw, "extract-distill"), {
            kind: "supported",
            transform: "replacement",
        })
        // Re-refining reads the ACTIVE text, never the raw underneath it.
        assert.equal(getManageableRegionBody(body, "extract-distill"), "REFINED")
    })

    it("makes prune idempotent and extract-distill a reject once the region is pruned", () => {
        assert.deepEqual(classifyAsyncRegionOperation(pruned, "prune"), { kind: "idempotent" })
        assert.deepEqual(classifyAsyncRegionOperation(pruned, "extract-distill"), {
            kind: "reject",
            reason: "no-body",
        })
        // The gate is what stops a stub reaching a re-distill as if it were refinable content.
        assert.equal(getManageableRegionBody(pruned, "extract-distill"), null)
    })

    it("rejects every operation on a bodyless or absent region, and exposes no body", () => {
        for (const op of ["prune", "extract-distill"] as const) {
            assert.deepEqual(classifyAsyncRegionOperation(bodyless, op), { kind: "reject", reason: "bodyless" })
            assert.deepEqual(classifyAsyncRegionOperation(gone, op), { kind: "reject", reason: "target-absent" })
            assert.equal(getManageableRegionBody(bodyless, op), null)
            assert.equal(getManageableRegionBody(gone, op), null)
        }
        assert.equal(getActiveRegionPartText(bodyless), null)
        assert.equal(getActiveRegionPartText(gone), null)
    })
})

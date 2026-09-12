/**
 * CP-ctx-058 L4b — the audit fixes and the first-use notice system.
 *
 * Each group pairs its positive with a CONFUSABLE negative: a case that reaches the same code by
 * the same path and must come out the other way. A positive alone cannot distinguish "the gate
 * works" from "the gate is stuck shut", which is the failure mode every one of these fixes was.
 */

import { describe, it, beforeEach } from "node:test"
import assert from "node:assert/strict"
import { createSessionState } from "../lib/state/state.js"
import {
    createOrdinaryBodyCounter,
    type OrdinaryBodyCounter,
    type OrdinaryBodyCounterDescriptor,
    type OrdinaryCounterRegistry,
    type OrdinaryCounterSelection,
} from "../lib/accounting/ordinary-body-counter.js"
import {
    FIXED_TIER_CAUSES,
    deriveFixedTier,
    firstReadingSharesBasis,
    type CounterDecision,
} from "../lib/messages/context-observation.js"
import {
    presentedFormIdentity,
    revalueCachedAmount,
} from "../lib/messages/informational-basis.js"
import { buildTopologyView } from "../lib/messages/topology-adapter.js"
import { buildManagementActiveView } from "../lib/messages/target-classification.js"
import {
    GPT_GENERATION_CLASS_POLICY_ID,
    O200K_REFERENCE_EVIDENCE_REF,
    routeSelfQualification,
} from "../lib/accounting/model-registrations.js"
import {
    formatBasisNotice,
    noticeStatusFor,
    recordBasisUse,
    resetBasisNoticeLedger,
    resolveOwnerSessionId,
    takeUnattemptedBasisNotices,
} from "../lib/accounting/basis-notice.js"

// ============================================================================
// Shared instruments
// ============================================================================

function counterFor(profileId: string): OrdinaryBodyCounter {
    return createOrdinaryBodyCounter(
        { profileId, algorithmRevision: "1", assetId: `asset-${profileId}` },
        (text: string) => Math.max(1, Math.ceil(text.length / 3)),
    )
}

const idOf = (c: OrdinaryBodyCounter) =>
    JSON.stringify([c.profileId, c.algorithmRevision, c.assetId])

/** A registry that maps chosen model ids to chosen counters, so ownership can be controlled. */
function registryMapping(
    byModelId: Record<string, OrdinaryBodyCounter>,
    legacy: OrdinaryBodyCounter,
): OrdinaryCounterRegistry {
    const pick = (identity: any) => byModelId[identity?.modelId] ?? legacy
    return Object.freeze({
        legacy,
        synchronousFallbacks: () => Object.freeze([]),
        selectPreferred: (identity: any) =>
            Object.freeze({
                counter: pick(identity),
                admission: "exact" as const,
                basis: "qualified" as const,
                reason: "test",
                fallbackCause: null,
                evidenceRef: null,
                classProxyId: null,
            }),
        resolvePreferred: (identity: any) => pick(identity),
        resolveDescriptor: (_d: OrdinaryBodyCounterDescriptor) => null,
        describeDescriptor: (_d: OrdinaryBodyCounterDescriptor) => null,
        isPrepared: () => true,
        prepareFor: async () => null,
        prepareDescriptor: async () => null,
    }) as any
}

const selection = (over: Partial<OrdinaryCounterSelection>): OrdinaryCounterSelection =>
    ({
        counter: counterFor("p"),
        admission: "unavailable",
        basis: "declared-fallback",
        reason: "test",
        fallbackCause: "no-qualified-profile",
        evidenceRef: null,
        classProxyId: null,
        ...over,
    }) as OrdinaryCounterSelection

// ============================================================================
// A. Endpoint failure must not fabricate a fixed tier (audit fix 1)
// ============================================================================

describe("CP-058 L4b — endpoint failure withholds the fixed tier", () => {
    it("an UNCOUNTABLE endpoint is reported as uncountable, not as absent", () => {
        // THE ORDERING IS THE POINT. An uncountable endpoint also has no token value, so if the
        // `firstUserTokens === null` branch were tested first, a message that is PRESENT but
        // unmeasurable would be reported as missing — a different and wrong diagnosis.
        const tier = deriveFixedTier({
            firstReadingInputSide: 52_000,
            firstUserTokens: null,
            endpointUnusable: FIXED_TIER_CAUSES.endpointUncountable,
        })
        assert.equal(tier.kind, "unavailable")
        assert.equal((tier as any).cause, FIXED_TIER_CAUSES.endpointUncountable)
    })

    it("a BASIS MISMATCH is reported as a mismatch even when a count exists", () => {
        const tier = deriveFixedTier({
            firstReadingInputSide: 52_000,
            firstUserTokens: 7,
            endpointUnusable: FIXED_TIER_CAUSES.endpointBasisMismatch,
        })
        assert.equal(tier.kind, "unavailable")
        assert.equal((tier as any).cause, FIXED_TIER_CAUSES.endpointBasisMismatch)
    })

    it("CONFUSABLE NEGATIVE: a countable, same-basis endpoint still yields a tier", () => {
        // Reaches the identical code with the identical inputs but no fault, and must come out
        // available — otherwise the gate above is simply stuck shut and proves nothing.
        const tier = deriveFixedTier({
            firstReadingInputSide: 52_000,
            firstUserTokens: 7,
            endpointUnusable: null,
        })
        assert.equal(tier.kind, "available")
        assert.equal((tier as any).tokens, 52_000 - 7)
    })
})

// ============================================================================
// A2. The same two gates, THROUGH THE ADAPTER — where the audit actually found them
// ============================================================================
//
// Group A pins `deriveFixedTier`'s contract and group B pins `firstReadingSharesBasis`. Neither
// touches the ADAPTER's use of them, which is where both defects lived — and the mutation harness
// proved it by restoring each defect and watching the suite stay green. These two cases close that
// gap at the level the audit reproduced.
//
// `countText` IS DELIBERATELY OMITTED from the input. It is the test seam, and every existing
// adapter fixture supplies it — which is exactly why the production `countEndpoint` default, the
// branch that used to carry `?? 0`, had never once been exercised by a test.

const THROWS_ON_JOINED = "%%JOINED%%"

function throwingRegistry(legacy: OrdinaryBodyCounter): OrdinaryCounterRegistry {
    return Object.freeze({
        legacy,
        synchronousFallbacks: () => Object.freeze([]),
        selectPreferred: () =>
            Object.freeze({
                counter: legacy,
                admission: "unavailable" as const,
                basis: "declared-fallback" as const,
                reason: "test",
                fallbackCause: "no-qualified-profile" as const,
                evidenceRef: null,
                classProxyId: null,
            }),
        resolvePreferred: () => legacy,
        resolveDescriptor: () => null,
        describeDescriptor: () => null,
        isPrepared: () => true,
        prepareFor: async () => null,
        prepareDescriptor: async () => null,
    }) as any
}

/** A counter that fails ONLY on the joined opening text — the audit's exact shape. */
function jointFailingCounter(): OrdinaryBodyCounter {
    return createOrdinaryBodyCounter(
        { profileId: "joint-fail", algorithmRevision: "1", assetId: "asset-joint-fail" },
        (text: string) => {
            // Succeeds on every PART, fails on the JOIN. This is why census success never
            // established endpoint success: the census counts parts, the endpoint counts the join.
            if (text.includes("ENDPOINT-A") && text.includes("ENDPOINT-B")) {
                throw new Error("injected joined-endpoint failure")
            }
            return Math.max(1, Math.ceil(text.length / 3))
        },
    )
}

function conversationWithTwoPartOpening(): any[] {
    return [
        {
            info: { id: "u1", sessionID: "ses_t", role: "user", time: { created: 100 } },
            parts: [
                { id: "u1a", type: "text", messageID: "u1", sessionID: "ses_t", text: "ENDPOINT-A" },
                { id: "u1b", type: "text", messageID: "u1", sessionID: "ses_t", text: "ENDPOINT-B" },
            ],
        },
        {
            info: {
                id: "a1",
                sessionID: "ses_t",
                role: "assistant",
                time: { created: 200 },
                providerID: "anthropic",
                modelID: "claude-opus-5",
                tokens: { input: 52_000, output: 100, cache: { read: 0, write: 0 } },
            },
            parts: [
                { id: "a1t", type: "text", messageID: "a1", sessionID: "ses_t", text: "reply" },
                { type: "step-finish", id: "sf1", messageID: "a1", sessionID: "ses_t" },
            ],
        },
    ]
}

function adapterInputWithProductionCounter(state: any, messages: any[]): any {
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
        toolStepAtPart: new Map(),
        omitBodyProtected: false,
    }
}

describe("CP-058 L4b — the gates hold THROUGH the adapter", () => {
    it("an endpoint the counter cannot measure withholds the tier, and NAMES why", () => {
        const state: any = createSessionState(throwingRegistry(jointFailingCounter()))
        state.sessionId = "ses_t"
        const messages = conversationWithTwoPartOpening()
        const view = buildTopologyView(adapterInputWithProductionCounter(state, messages))
        assert.match(
            view.block,
            new RegExp(FIXED_TIER_CAUSES.endpointUncountable),
            "a fabricated tier is what the `?? 0` produced; the cause must appear instead",
        )
    })

    it("a first reading under another counter withholds the tier through the adapter too", () => {
        // The reading is Opus; the session's basis resolves to a GPT-ish counter, so the
        // subtraction would mix bases. CP Rev 6 A4 forbids it.
        const gpt = counterFor("o200kBaseLiteral")
        const opus = counterFor("claude-opus")
        const state: any = createSessionState(
            registryMapping({ "claude-opus-5": opus }, gpt),
        )
        state.sessionId = "ses_t"
        const messages = conversationWithTwoPartOpening()
        // Make the opening countable, so ONLY the ownership fault is in play.
        messages[0].parts[1].text = "PLAIN-B"
        const view = buildTopologyView(adapterInputWithProductionCounter(state, messages))
        assert.match(view.block, new RegExp(FIXED_TIER_CAUSES.endpointBasisMismatch))
    })

    it("CONFUSABLE NEGATIVE: a countable, same-basis endpoint still publishes a tier", () => {
        const legacy = counterFor("legacy-test")
        const state: any = createSessionState(throwingRegistry(legacy))
        state.sessionId = "ses_t"
        const messages = conversationWithTwoPartOpening()
        messages[0].parts[0].text = "PLAIN-A"
        messages[0].parts[1].text = "PLAIN-B"
        const view = buildTopologyView(adapterInputWithProductionCounter(state, messages))
        assert.equal(
            new RegExp(FIXED_TIER_CAUSES.endpointUncountable).test(view.block),
            false,
            "without a fault the tier must be published — otherwise the gates are stuck shut",
        )
        assert.equal(
            new RegExp(FIXED_TIER_CAUSES.endpointBasisMismatch).test(view.block),
            false,
        )
    })
})

// ============================================================================
// B. First-reading ownership (audit fix 2)
// ============================================================================

describe("CP-058 L4b — first-reading ownership gates the subtraction", () => {
    const opus = counterFor("claude-opus")
    const gpt = counterFor("o200kBaseLiteral")
    const state = () =>
        createSessionState(registryMapping({ "claude-opus-5": opus, "gpt-6-astra": gpt }, opus))

    it("a first reading measured under ANOTHER counter does not share the basis", () => {
        // CP Rev 6 A4: "a first reading from another model is not converted merely by subtracting
        // text with today's counter."
        const shares = firstReadingSharesBasis(
            state(),
            { providerID: "anthropic", modelID: "claude-opus-5" } as any,
            { kind: "declared-fallback", counterId: idOf(gpt), classProxyId: null } as CounterDecision,
        )
        assert.equal(shares, false)
    })

    it("CONTROL: a first reading under the SAME counter does share it", () => {
        const shares = firstReadingSharesBasis(
            state(),
            { providerID: "openai", modelID: "gpt-6-astra" } as any,
            { kind: "declared-fallback", counterId: idOf(gpt), classProxyId: null } as CounterDecision,
        )
        assert.equal(shares, true, "same arithmetic must qualify, or no session could subtract")
    })

    it("an unavailable decision never shares a basis", () => {
        assert.equal(
            firstReadingSharesBasis(
                state(),
                { providerID: "openai", modelID: "gpt-6-astra" } as any,
                { kind: "unavailable", cause: "no current request" } as CounterDecision,
            ),
            false,
        )
    })

    it("an unreadable first reading is not a licence to subtract", () => {
        assert.equal(
            firstReadingSharesBasis(state(), null, {
                kind: "declared-fallback",
                counterId: idOf(gpt),
                classProxyId: null,
            } as CounterDecision),
            false,
        )
    })
})

// ============================================================================
// C. The form identity must not collide (audit fix 3)
// ============================================================================

/** The SUPERSEDED 32-bit digest, kept here only to prove the pair genuinely collided under it. */
function fnv1a32(text: string): number {
    let hash = 0x811c9dc5
    for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i)
        hash = Math.imul(hash, 0x01000193)
    }
    return hash >>> 0
}

describe("CP-058 L4b — form identity is collision-resistant", () => {
    // Found by deterministic search through the SAME structural signature (2 spans, 39 chars), so
    // `kind + spans + chars` is identical for both and only the digest can separate them.
    const spanA = ["XXXXXXXXXXXXXXXXXXXXXXXXX", "00000000003uzx"]
    const spanB = ["XXXXXXXXXXXXXXXXXXXXXXXXX", "0000000000a2ad"]

    it("PREMISE: this pair really did collide under the 32-bit digest", () => {
        const a = fnv1a32(spanA.join("\u0000"))
        const b = fnv1a32(spanB.join("\u0000"))
        assert.equal(a, b, "premise of this whole group — if this fails the fixture is not a collision")
        assert.equal(a.toString(16), "bd8929e7")
    })

    it("the pair is SEPARATED by the current identity", () => {
        assert.notEqual(
            presentedFormIdentity("raw-terminal", spanA),
            presentedFormIdentity("raw-terminal", spanB),
        )
    })

    it("and the behavioural consequence: the collision pair now RECOUNTS", () => {
        // Under the old digest this reused a stale amount, reporting the previous body's count for
        // the new one. That is the silently-wrong-amount class the rule exists to prevent.
        const c = counterFor("p1")
        // `counter` is REQUIRED here. Omitting it (the `as` cast will let you) makes every count
        // throw, `revalueCachedAmount` withhold, and every field come back `undefined` — at which
        // point an equality assertion between two withheld amounts passes and proves nothing.
        const decision = {
            kind: "declared-fallback",
            counter: c,
            counterId: idOf(c),
            classProxyId: null,
        } as CounterDecision

        const first = revalueCachedAmount(
            decision,
            undefined,
            presentedFormIdentity("raw-terminal", spanA),
            spanA,
        )
        assert.notEqual(first.tokens, undefined, "premise: the first valuation must have COUNTED")
        const second = revalueCachedAmount(
            decision,
            first,
            presentedFormIdentity("raw-terminal", spanB),
            spanB,
        )
        assert.notEqual(second.formId, first.formId, "the two forms must be distinguishable")
        assert.notEqual(
            second.tokens,
            undefined,
            "and the new form must carry its own count, not the previous one's",
        )
    })

    it("POSITIVE CONTROL: an unchanged form is still reused", () => {
        const c = counterFor("p1")
        const decision = {
            kind: "declared-fallback",
            counter: c,
            counterId: idOf(c),
            classProxyId: null,
        } as CounterDecision
        const form = presentedFormIdentity("raw-terminal", spanA)
        const first = revalueCachedAmount(decision, undefined, form, spanA)
        const second = revalueCachedAmount(decision, first, form, spanA)
        // The premise, asserted rather than assumed: without it this whole control is satisfied by
        // two WITHHELD amounts comparing equal as `undefined`, which is how it passed before.
        assert.notEqual(first.tokens, undefined, "premise: the valuation must have COUNTED")
        assert.equal(second.tokens, first.tokens)
        assert.equal(second.formId, first.formId)
    })
})

// ============================================================================
// D. A class-proxy route must name its policy
// ============================================================================

describe("CP-058 L4b — class-proxy routes carry a policy id", () => {
    const base = { providerId: "openai", modelId: "gpt-x", bodyProfileId: "o200kBaseLiteral" }

    it("a class-proxy route yields a NON-NULL policy id", () => {
        const q = routeSelfQualification({
            ...base,
            admission: "class-proxy",
            evidenceRef: O200K_REFERENCE_EVIDENCE_REF,
            classProxyId: GPT_GENERATION_CLASS_POLICY_ID,
        } as any)
        assert.equal(q?.classProxyId, GPT_GENERATION_CLASS_POLICY_ID)
    })

    it("CONTROL: an exact route yields null, because no policy qualified it", () => {
        const q = routeSelfQualification({
            ...base,
            admission: "exact",
            evidenceRef: "testing/x.json",
        } as any)
        assert.equal(q?.classProxyId, null)
    })

    it("a class-proxy route WITHOUT a policy is rejected at the table boundary", () => {
        // Typed AND validated: the type stops a hand-written call, this stops a table row.
        assert.throws(
            () =>
                routeSelfQualification({
                    ...base,
                    admission: "class-proxy",
                    evidenceRef: O200K_REFERENCE_EVIDENCE_REF,
                } as any),
            /class/i,
        )
    })

    it("a NON-class-proxy route naming a policy is also rejected", () => {
        assert.throws(
            () =>
                routeSelfQualification({
                    ...base,
                    admission: "exact",
                    evidenceRef: "testing/x.json",
                    classProxyId: GPT_GENERATION_CLASS_POLICY_ID,
                } as any),
            /class/i,
        )
    })

    it("the o200k evidence reference is the committed record, not the in-suite recipe", () => {
        // Asserted as a STRING only. The CP records `evidenceRef` as informational, so product
        // code must not dereference it — a registration table cannot depend on a path that does
        // not ship with the package.
        assert.ok(O200K_REFERENCE_EVIDENCE_REF.length > 0)
        assert.equal(
            O200K_REFERENCE_EVIDENCE_REF,
            "testing/model-tokenizers/cp-ctx-058/results/o200k-reference-conformance.json",
        )
    })
})

// ============================================================================
// F. First-use notices
// ============================================================================

describe("CP-058 L4b — which selections are disclosed", () => {
    it("an unconfirmed class proxy is disclosed as its own status", () => {
        assert.equal(
            noticeStatusFor(selection({ admission: "class-proxy", fallbackCause: null })),
            "unconfirmed-class-proxy",
        )
    })

    it("an unqualified basis is disclosed", () => {
        assert.equal(
            noticeStatusFor(selection({ admission: "unavailable", fallbackCause: "no-qualified-profile" })),
            "unqualified",
        )
    })

    it("a broken engine is disclosed as unavailable", () => {
        assert.equal(
            noticeStatusFor(selection({ admission: "unavailable", fallbackCause: "engine-unavailable" })),
            "unavailable",
        )
    })

    it("QUIET: a qualified model stays quiet — the legacy-HOLD case", () => {
        // A4: a qualified model continuing an older estimate is not an unsupported model.
        assert.equal(noticeStatusFor(selection({ admission: "exact", fallbackCause: null })), null)
        assert.equal(
            noticeStatusFor(selection({ admission: "qualified-proxy", fallbackCause: null })),
            null,
        )
    })

    it("QUIET: an unprepared engine is a lifecycle state, not a defect", () => {
        // Disclosing this would teach a user to ignore the message that means the artifact is
        // actually broken — the distinction the registry's own type documents.
        assert.equal(
            noticeStatusFor(selection({ admission: "unavailable", fallbackCause: "engine-not-prepared" })),
            null,
        )
    })
})

describe("CP-058 L4b — one notice per (owner, model, status)", () => {
    beforeEach(() => resetBasisNoticeLedger())

    const use = (over: any = {}) =>
        recordBasisUse({
            ownerSessionId: "ses_root",
            ownerResolved: true,
            sessionId: "ses_root",
            modelLabel: "openai/gpt-6-astra",
            status: "unqualified",
            basisLabel: "a general-purpose estimator (legacy)",
            job: "context accounting",
            ...over,
        })

    it("the first use creates a record and a repeat does not", () => {
        assert.notEqual(use(), null)
        assert.equal(use(), null, "a second use of the same key must not create a second notice")
    })

    it("a repeat still MERGES its job and its session, so the notice stays truthful", () => {
        use()
        use({ sessionId: "ses_child", job: "sweep valuation" })
        const [record] = takeUnattemptedBasisNotices()
        assert.deepEqual(record.jobs, ["context accounting", "sweep valuation"])
        assert.deepEqual(record.contributingSessionIds, ["ses_root", "ses_child"])
    })

    it("a LATER DIFFERENT STATUS for the same model is its own first-use event", () => {
        assert.notEqual(use(), null)
        assert.notEqual(
            use({ status: "unconfirmed-class-proxy" }),
            null,
            "a changed status is new information and must be disclosed",
        )
    })

    it("ONE ATTEMPT: a taken notice is not offered again", () => {
        use()
        assert.equal(takeUnattemptedBasisNotices().length, 1)
        assert.equal(
            takeUnattemptedBasisNotices().length,
            0,
            "the channel cannot confirm delivery, so a retry would duplicate or loop",
        )
    })

    it("delegated children COALESCE onto one notice for the owner", () => {
        assert.notEqual(
            use({ sessionId: "ses_kid1", ownerSessionId: "ses_root" }),
            null,
        )
        assert.equal(use({ sessionId: "ses_kid2", ownerSessionId: "ses_root" }), null)
        const due = takeUnattemptedBasisNotices()
        assert.equal(due.length, 1, "one burst, one notice")
        assert.equal(due[0].ownerSessionId, "ses_root")
        assert.ok(due[0].contributingSessionIds.includes("ses_kid2"))
    })
})

describe("CP-058 L4b — owner resolution walks to the root", () => {
    beforeEach(() => resetBasisNoticeLedger())

    it("a two-level ancestry resolves to the ROOT, not the immediate parent", () => {
        const parents: Record<string, string | null> = {
            ses_subsub: "ses_sub",
            ses_sub: "ses_root",
            ses_root: null,
        }
        return resolveOwnerSessionId("ses_subsub", async (id) => parents[id] ?? null).then((r) => {
            assert.equal(r.ownerSessionId, "ses_root")
            assert.equal(r.resolved, true)
        })
    })

    it("CONTROL: a root session resolves to itself", async () => {
        const r = await resolveOwnerSessionId("ses_root", async () => null)
        assert.equal(r.ownerSessionId, "ses_root")
        assert.equal(r.resolved, true)
    })

    it("A FAILED LOOKUP IS NOT PROOF OF ROOT OWNERSHIP", async () => {
        // `isSubAgentSession` returns false on a caught error, conflating "this is a root" with
        // "I could not find out". Treating the second as the first would address a subagent's
        // notice to the subagent's own thread, where no user would ever see it.
        const r = await resolveOwnerSessionId("ses_child", async () => {
            throw new Error("host unreachable")
        })
        assert.equal(r.resolved, false)
        assert.equal(r.ownerSessionId, "ses_child", "fall back to the raiser, and say so")
    })

    it("a cycle is a broken ancestry, not an answer", async () => {
        const loop: Record<string, string> = { a: "b", b: "a" }
        const r = await resolveOwnerSessionId("a", async (id) => loop[id])
        assert.equal(r.resolved, false)
    })
})

describe("CP-058 L4b — the notice a user actually reads", () => {
    beforeEach(() => resetBasisNoticeLedger())

    const record = (over: any = {}) => ({
        ownerSessionId: "ses_root",
        ownerResolved: true,
        modelLabel: "openai/gpt-6-astra",
        status: "unqualified" as const,
        basisLabel: "a general-purpose estimator (legacy-claude2)",
        jobs: ["context accounting"],
        contributingSessionIds: ["ses_root"],
        ...over,
    })

    it("names the model, the basis, the affected work, and the limitation", () => {
        const text = formatBasisNotice(record())
        assert.match(text, /openai\/gpt-6-astra/)
        assert.match(text, /general-purpose estimator/)
        assert.match(text, /context accounting/)
        assert.match(text, /may differ from the provider/)
    })

    it("carries NO project vocabulary a user would not recognise", () => {
        const text = formatBasisNotice(record())
        for (const jargon of ["admission", "declared fallback", "epoch", "qualified-proxy", "descriptor"]) {
            assert.equal(
                text.toLowerCase().includes(jargon),
                false,
                `the notice must not say "${jargon}" to a user`,
            )
        }
    })

    it("a class proxy is described as unconfirmed rather than unsupported", () => {
        const text = formatBasisNotice(
            record({ status: "unconfirmed-class-proxy", basisLabel: "a tokenizer matched to its model generation (o200kBaseLiteral)" }),
        )
        assert.match(text, /not been confirmed/)
    })

    it("lists the other affected sessions, and only when there are some", () => {
        const withKids = formatBasisNotice(
            record({ contributingSessionIds: ["ses_root", "ses_kid1"] }),
        )
        assert.match(withKids, /Also affects session: ses_kid1/)
        assert.equal(/Also affects/.test(formatBasisNotice(record())), false)
    })

    it("says so when it could not determine the owner", () => {
        const text = formatBasisNotice(
            record({ ownerResolved: false, contributingSessionIds: ["ses_child"] }),
        )
        assert.match(text, /could not determine which conversation owns/)
    })
})

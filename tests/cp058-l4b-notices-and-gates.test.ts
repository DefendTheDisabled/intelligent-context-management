/**
 * CP-ctx-058 L4b — the audit fixes (groups A–E).
 *
 * Each group pairs its positive with a CONFUSABLE negative: a case that reaches the same code by
 * the same path and must come out the other way. A positive alone cannot distinguish "the gate
 * works" from "the gate is stuck shut", which is the failure mode every one of these fixes was.
 *
 * ⚠ THE FILENAME IS HISTORICAL. Group F — the first-use NOTICE system: which selections were
 * disclosed, the one-notice-per-(owner, model, status) ledger, the owner-ancestry walk, and the
 * text a user actually read — was removed on 2026-09-18 when the user withdrew that channel as
 * unactionable. The file is deliberately NOT renamed: its name is referenced from sibling suites,
 * mutation manifests and the implementation plan, and the churn would buy nothing. What remains is
 * gates: the fixed-tier endpoint guard, the adapter wiring, first-reading ownership, form identity,
 * and class-proxy policy ids — none of which ever belonged to the notice.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState } from "../lib/state/state.js"
import {
    createOrdinaryBodyCounter,
    type OrdinaryBodyCounter,
    type OrdinaryBodyCounterDescriptor,
    type OrdinaryCounterRegistry,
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
    INJECTED_OPUS_IDENTITY,
    injectedModernRegistry,
} from "./cp058-injected-modern-registry.js"
import {
    establishTestOrdinaryEpoch,
    recordAliasProvenance,
} from "./ordinary-epoch-fixture.js"
import {
    GPT_GENERATION_CLASS_POLICY_ID,
    O200K_REFERENCE_EVIDENCE_REF,
    routeSelfQualification,
} from "../lib/accounting/model-registrations.js"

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

// `registryMapping` was DELETED at the L4 fixes (CP-ctx-058). It keyed counter selection on the
// MODEL NAME, which cannot express production's actual rule — Claude registrations qualify on a
// CORROBORATED API IDENTITY — so it could not represent "registered but uncorroborated", the exact
// state in which the first-reading gate was failing. A fake that cannot express the failing state
// cannot detect it, and this one reported the gate healthy while every real Opus reading resolved
// to legacy. Replaced by the real registry via `injectedModernRegistry()`.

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
        // CP-ctx-058 L4: no route table, so no identity qualifies a profile — `null` means the
        // declared legacy fallback, which is this fixture's own throwing counter.
        describeIdentity: () => null,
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
    // CP-ctx-058 L4 fixes 2 (R2): attribute the readings. Ownership is checked BEFORE
    // countability, so an unattributed reading reports `endpointIdentityUnknown` and preempts the
    // `endpointUncountable` these cases are about. Attribution lets the intended fault surface.
    // (Cases that set their own observation are unaffected: this writes the same identity.)
    recordAliasProvenance(state, messages)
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

describe("CP-058 L4b — the gates hold THROUGH the adapter", () => {
    it("an endpoint the counter cannot measure withholds the tier, and NAMES why", () => {
        const state: any = createSessionState(throwingRegistry(jointFailingCounter()))
        state.sessionId = "ses_t"
        const messages = conversationWithTwoPartOpening()
        const view = buildTopologyView(adapterInputWithProductionCounter(state, messages))
        // CP-ctx-058 L10d — the cause is asserted on the view, which is where it now travels to
        // the debug log; the ROW is asserted to still mark the tier withheld. Together these
        // keep the leaf's original claim intact: no fabricated tier, and the diagnosis survives.
        assert.equal(
            view.fixedCause,
            FIXED_TIER_CAUSES.endpointUncountable,
            "a fabricated tier is what the `?? 0` produced; the cause must be recorded instead",
        )
        assert.match(
            view.block,
            /^fixed\s+unavailable/m,
            "the row must mark the tier withheld rather than publishing a fabricated figure",
        )
    })

    // ------------------------------------------------------------------------------------
    // The discriminating PAIR, through the adapter, on the REAL registry. Astra observed the
    // defect invert BOTH of these: an Opus reading under an Opus basis was wrongly WITHHELD,
    // and an Opus reading under a legacy basis was wrongly ACCEPTED (fixed 52,993 / System
    // 52,994). One test alone cannot separate "the gate works" from "the gate is stuck".
    // ------------------------------------------------------------------------------------

    /** The conversation plus the provenance record the real `chat.params` hook writes. */
    async function opusReadingSession(): Promise<{ state: any; messages: any[] }> {
        const { registry } = await injectedModernRegistry()
        const state: any = createSessionState(registry)
        state.sessionId = "ses_t"
        const messages = conversationWithTwoPartOpening()
        // Countable opening, so ONLY the ownership question is in play.
        messages[0].parts[0].text = "PLAIN-A"
        messages[0].parts[1].text = "PLAIN-B"
        // `info` carries the ALIAS; the corroborated API identity lives here, which is exactly
        // what the defect discarded.
        state.ordinaryRequestObservations.set("a1", {
            providerId: INJECTED_OPUS_IDENTITY.providerId,
            modelId: INJECTED_OPUS_IDENTITY.modelId,
            apiModelId: INJECTED_OPUS_IDENTITY.apiModelId,
        })
        return { state, messages }
    }

    it("Opus reading, LEGACY basis → the tier is WITHHELD through the adapter", async () => {
        // No epoch, so the decision is a declared fallback on the registry's legacy counter.
        // Under the defect this was ACCEPTED and published a cross-basis subtraction.
        const { state, messages } = await opusReadingSession()
        const view = buildTopologyView(adapterInputWithProductionCounter(state, messages))
        // CP-ctx-058 L10d — re-aimed to the view, by equality. This is the ACCEPT half of the
        // discriminating pair the comment above describes, so naming the exact cause matters:
        // a block regex could not distinguish a mismatch from any other withholding.
        assert.equal(view.fixedCause, FIXED_TIER_CAUSES.endpointBasisMismatch)
        assert.match(view.block, /^fixed\s+unavailable/m, "the row must still mark it withheld")
    })

    it("Opus reading, OPUS basis → the tier is PUBLISHED through the adapter", async () => {
        // Under the defect this was WITHHELD, because the resolution dropped `apiModelId` and
        // landed on legacy, making a session disagree with its own first reading.
        const { state, messages } = await opusReadingSession()
        establishTestOrdinaryEpoch(state, INJECTED_OPUS_IDENTITY as any)
        state.modelLimitsFor = { ...INJECTED_OPUS_IDENTITY }
        const view = buildTopologyView(adapterInputWithProductionCounter(state, messages))
        assert.equal(
            new RegExp(FIXED_TIER_CAUSES.endpointBasisMismatch).test(view.block),
            false,
            "a session must be allowed to subtract text it measured under its own counter",
        )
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
    // THE REAL REGISTRY, not a name-keyed fake.
    //
    // This group previously used a `registryMapping` fake that selected a counter by MODEL NAME.
    // That is precisely why it concealed the defect: production Claude registrations qualify on a
    // CORROBORATED API IDENTITY, and a name-keyed fake cannot express "registered but
    // uncorroborated" — so the gate passed its tests while resolving every real Opus reading to
    // legacy. A fake that cannot represent the failing state cannot detect it.
    const READING_ID = "a1"

    async function opusSession() {
        const { registry, selected } = await injectedModernRegistry()
        const state: any = createSessionState(registry)
        state.sessionId = "ses_t"
        // The provenance record the real `chat.params` hook writes: alias PLUS the corroborated
        // API identity. `info` alone carries only the alias.
        state.ordinaryRequestObservations.set(READING_ID, {
            providerId: INJECTED_OPUS_IDENTITY.providerId,
            modelId: INJECTED_OPUS_IDENTITY.modelId,
            apiModelId: INJECTED_OPUS_IDENTITY.apiModelId,
        })
        const info = {
            id: READING_ID,
            providerID: INJECTED_OPUS_IDENTITY.providerId,
            modelID: INJECTED_OPUS_IDENTITY.modelId,
        }
        const decisionOn = (counter: OrdinaryBodyCounter): CounterDecision =>
            ({
                kind: "declared-fallback",
                counter,
                counterId: idOf(counter),
                classProxyId: null,
            }) as CounterDecision
        return { state, registry, selected, info, decisionOn }
    }

    it("THE CASE THE OLD FIXTURE INVERTED: Opus reading, Opus basis → shares", async () => {
        // Astra observed this WITHHELD in production ("first reading was measured under a
        // different counter") because the resolution discarded `apiModelId` and landed on legacy.
        const { state, selected, info, decisionOn } = await opusSession()
        // R2 made this THREE-valued: `"shares" | "mismatch" | "unknown"`, because "we cannot
        // attribute this reading" is not the same claim as "it was measured elsewhere".
        assert.equal(
            firstReadingSharesBasis(state, info as any, decisionOn(selected)),
            "shares",
            "a reading and a basis that are the same model must share — otherwise no session subtracts",
        )
    })

    it("Opus reading, LEGACY basis → does not share", async () => {
        // Astra observed this wrongly ACCEPTED (fixed 52,993 / System 52,994) — the cross-basis
        // subtraction the gate exists to prevent.
        const { state, registry, info, decisionOn } = await opusSession()
        assert.equal(
            firstReadingSharesBasis(state, info as any, decisionOn(registry.legacy)),
            "mismatch",
        )
    })

    it("the comparison costs NO executable resolution — `synchronousFallbacks()` stays empty", async () => {
        // Astra's L5 note: an older-model-first case took a synchronous preparation fallback
        // during topology construction. Comparing on descriptor METADATA is what keeps a
        // diagnostic from forcing an engine load mid-render.
        const { state, registry, selected, info, decisionOn } = await opusSession()
        firstReadingSharesBasis(state, info as any, decisionOn(selected))
        firstReadingSharesBasis(state, info as any, decisionOn(registry.legacy))
        assert.deepEqual(
            [...registry.synchronousFallbacks()],
            [],
            "a comparison must not prepare an engine",
        )
    })

    it("an unavailable decision never shares a basis", async () => {
        const { state, info } = await opusSession()
        assert.equal(
            firstReadingSharesBasis(state, info as any, {
                kind: "unavailable",
                cause: "no current request",
            } as CounterDecision),
            "unknown",
        )
    })

    it("an unreadable first reading is not a licence to subtract", async () => {
        const { state, selected, decisionOn } = await opusSession()
        assert.equal(firstReadingSharesBasis(state, null, decisionOn(selected)), "unknown")
    })

    it("an UNATTRIBUTABLE reading is `unknown` — it does NOT fall back to legacy (R2)", async () => {
        // SUPERSEDED SUBJECT, renamed deliberately. This case previously asserted that a reading
        // with no provenance "falls back to legacy", which is precisely the behaviour R2 removed:
        // treating absence of qualification evidence as proof of legacy arithmetic is what let
        // Opus-first/legacy-current share and republish the 52,993/52,994 subtraction.
        //
        // With no observation and no retained binding there is no evidence either way, so the
        // answer is `unknown` and the consumer withholds under its own cause. The limitation is
        // unchanged in shape — a registered model whose reading predates provenance recording is
        // still indistinguishable from an unregistered one — but it is now REPORTED rather than
        // silently resolved to legacy.
        const { state, selected, decisionOn } = await opusSession()
        const uncorroborated = {
            id: "no-observation",
            providerID: INJECTED_OPUS_IDENTITY.providerId,
            modelID: INJECTED_OPUS_IDENTITY.modelId,
        }
        assert.equal(
            firstReadingSharesBasis(state, uncorroborated as any, decisionOn(selected)),
            "unknown",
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
    // THE PRODUCTION-SHAPED PAIR, from the audit (CP-ctx-058 L4 fixes, record (i)). These are the
    // two SPANS of a cached tool output — the tool input, then the output body — for cache call id
    // `toolu_output123`, where the stale amount republished 17 for a body that now counts 16.
    //
    // I previously recorded these as "cache entry IDs, not span content" and claimed the pair was
    // not reconstructible from the audit line. That was a misreading: they are output contents,
    // and they collide exactly as reported. Corrected here and in plan §7.15.
    const TOOL_INPUT = '{"filePath":"public.txt"}'
    const prodA = [TOOL_INPUT, "05g7rq01le1vmz"]
    const prodB = [TOOL_INPUT, "114ip941bqvfbv"]

    // The second fixture, found by deterministic search through the SAME structural signature
    // (2 spans, 39 chars), so `kind + spans + chars` is identical for both and only the digest can
    // separate them. Retained because it was built to be minimal and is easy to reason about.
    const spanA = ["XXXXXXXXXXXXXXXXXXXXXXXXX", "00000000003uzx"]
    const spanB = ["XXXXXXXXXXXXXXXXXXXXXXXXX", "0000000000a2ad"]

    it("PREMISE (production pair): the audit's spans really did collide under the 32-bit digest", () => {
        const a = fnv1a32(prodA.join("\u0000"))
        assert.equal(a, fnv1a32(prodB.join("\u0000")))
        assert.equal(a.toString(16), "7d950d41", "the digest the audit reported")
    })

    it("the production pair is SEPARATED by the current identity", () => {
        assert.notEqual(
            presentedFormIdentity("raw-terminal", prodA),
            presentedFormIdentity("raw-terminal", prodB),
        )
    })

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

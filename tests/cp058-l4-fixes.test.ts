/**
 * CP-ctx-058 L4 fixes — Astra's close audit of `1a1e268`.
 *
 * Two blockers and three should-fixes, each of which shares one shape: AN UNESTABLISHED ANSWER
 * WEARING THE COSTUME OF AN ESTABLISHED ONE. A failed session lookup became "this is a root". An
 * exhausted ancestry walk became "this is a root". A discarded API identity became "this reading
 * was measured under a different counter". A selected counter became "ICM is counting with it".
 * Each test below therefore pins the DISTINCTION, not just the happy path.
 */

import { describe, it, beforeEach } from "node:test"
import assert from "node:assert/strict"
import {
    hasCounterBeenUsed,
    markCounterUsed,
    parentIdFromSessionGet,
    resetBasisNoticeLedger,
    resolveOwnerSessionId,
} from "../lib/accounting/basis-notice.js"
import {
    destinationParams,
    emitBasisNotices,
    noteBasisUseAtIngress,
} from "../lib/hooks.js"
import {
    recordBasisUse,
    takeUnattemptedBasisNotices,
} from "../lib/accounting/basis-notice.js"
import { countBody } from "../lib/state/ordinary-accounting.js"
import { createOrdinaryBodyCounter } from "../lib/accounting/ordinary-body-counter.js"
import { createSessionState } from "../lib/state/state.js"
import { analyzeTokens } from "../lib/commands/context.js"
import { FIXED_TIER_CAUSES } from "../lib/messages/context-observation.js"
import {
    INJECTED_OPUS_IDENTITY,
    injectedModernRegistry,
} from "./cp058-injected-modern-registry.js"
import { establishTestOrdinaryEpoch } from "./ordinary-epoch-fixture.js"

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
}

// ============================================================================
// BLOCKER 1 — the notice must carry the DESTINATION's parameters
// ============================================================================
//
// The host treats an agent/model on a prompt as an INSTRUCTION: `session/prompt.ts:1264-1280`
// compares the supplied pair against the destination's current pair and calls
// `sessions.setAgentModel` when they differ — BEFORE the `noReply` short-circuit at `:1722`. So a
// notice raised in a GPT subagent and addressed to the user's root could switch the root to GPT.
//
// Omitting is NOT a fix: an omitted agent resolves to `agents.defaultInfo()` (`:1219-1220`), not
// to the destination's agent, and the model then prefers that agent's own (`:1229`).

describe("CP-058 L4 fix — destination-safe notice parameters", () => {
    const rootClient = (over: any = {}) => ({
        session: {
            get: async () => ({
                data: {
                    agent: "principal-fable",
                    model: { providerID: "anthropic", id: "claude-opus-5", variant: "default" },
                    ...over,
                },
            }),
        },
    })

    it("returns the DESTINATION's own agent and model", async () => {
        const params = await destinationParams(rootClient(), "ses_root", noopLogger)
        assert.equal(params?.agent, "principal-fable")
        assert.equal(params?.providerId, "anthropic")
        assert.equal(params?.modelId, "claude-opus-5")
    })

    it("CONTROL: it is NOT the emitting session's pair", async () => {
        // The captured audit showed a notice addressed to the root carrying the child's agent and
        // a GPT model while the root reported Principal-Fable/Opus. Nothing here may reintroduce
        // that: the only input is the destination id.
        const params = await destinationParams(rootClient(), "ses_root", noopLogger)
        assert.notEqual(params?.agent, "assistant-flash")
        assert.notEqual(params?.providerId, "openai")
    })

    it("a stored `default` variant is sent as ABSENT, because that is how the host compares", async () => {
        // `:1268` normalizes `variant === "default"` to `undefined` before comparing. Echoing
        // "default" back verbatim would read as a DIFFERENCE and fire the very setAgentModel this
        // function exists to avoid.
        const params = await destinationParams(rootClient(), "ses_root", noopLogger)
        assert.equal("variant" in (params as object), false)
    })

    it("a non-default variant IS carried", async () => {
        const client = rootClient({
            model: { providerID: "anthropic", id: "claude-opus-5", variant: "thinking" },
        })
        const params = await destinationParams(client, "ses_root", noopLogger)
        assert.equal(params?.variant, "thinking")
    })

    it("an error tuple yields null — DO NOT SEND", async () => {
        const client = { session: { get: async () => ({ error: { status: 404 } }) } }
        assert.equal(await destinationParams(client, "ses_gone", noopLogger), null)
    })

    it("a session with no model yields null — DO NOT SEND", async () => {
        const client = { session: { get: async () => ({ data: { agent: "build" } }) } }
        assert.equal(await destinationParams(client, "ses_root", noopLogger), null)
    })

    it("a thrown lookup yields null rather than propagating", async () => {
        const client = {
            session: {
                get: async () => {
                    throw new Error("transport")
                },
            },
        }
        assert.equal(await destinationParams(client, "ses_root", noopLogger), null)
    })
})

// ============================================================================
// BLOCKER 1 at its USE SITE — the captured prompt, per Astra's acceptance
// ============================================================================
//
// `destinationParams` being correct proves nothing if the emission loop does not call it. That is
// the gap that let mutations (a)/(b) survive at L4b and the `/icm context` gate survive 4,073
// tests: a fix tested only at its helper is not tested where it is used.

describe("CP-058 L4 fix — the emitted prompt carries the ROOT's parameters", () => {
    beforeEach(() => resetBasisNoticeLedger())

    const ROOT_PAIR = {
        agent: "principal-fable",
        model: { providerID: "anthropic", id: "claude-opus-5", variant: "default" },
    }
    /** What the EMITTING child would have supplied before the fix. */
    const CHILD_AGENT = "assistant-flash"
    const CHILD_PROVIDER = "openai"

    function capturingClient() {
        const prompts: any[] = []
        return {
            prompts,
            session: {
                get: async () => ({ data: ROOT_PAIR }),
                prompt: async (call: any) => {
                    prompts.push(call)
                    return { data: {} }
                },
            },
        }
    }

    async function emitOne(client: any) {
        recordBasisUse({
            ownerSessionId: "ses_root",
            ownerResolved: true,
            sessionId: "ses_child",
            modelLabel: `${CHILD_PROVIDER}/gpt-6-astra`,
            status: "unqualified",
            basisLabel: "a general-purpose estimator (legacy)",
            job: "context accounting",
        })
        const childState: any = createSessionState()
        childState.sessionId = "ses_child"
        await emitBasisNotices(client, childState, [], noopLogger)
    }

    it("is ADDRESSED to the root", async () => {
        const client = capturingClient()
        await emitOne(client)
        assert.equal(client.prompts.length, 1)
        assert.equal(client.prompts[0].path.id, "ses_root")
    })

    it("carries the ROOT's agent and model, not the emitter's", async () => {
        const client = capturingClient()
        await emitOne(client)
        const body = client.prompts[0].body
        assert.equal(body.agent, ROOT_PAIR.agent)
        assert.equal(body.model.providerID, "anthropic")
        assert.equal(body.model.modelID, "claude-opus-5")
    })

    it("CONTROL: a prompt carrying the CHILD's pair is refused by this test", async () => {
        // The host calls `sessions.setAgentModel` when the supplied pair differs from the
        // destination's (`session/prompt.ts:1264-1280`), BEFORE the `noReply` return at `:1722`.
        // So this is not mislabelling — it would RECONFIGURE the user's root session.
        const client = capturingClient()
        await emitOne(client)
        const body = client.prompts[0].body
        assert.notEqual(body.agent, CHILD_AGENT, "the emitter's agent must never reach the root")
        assert.notEqual(body.model?.providerID, CHILD_PROVIDER)
    })

    it("sends NOTHING when the destination's pair cannot be established", async () => {
        const client = {
            prompts: [] as any[],
            session: {
                get: async () => ({ error: { status: 404 } }),
                prompt: async (call: any) => {
                    ;(client.prompts as any[]).push(call)
                    return { data: {} }
                },
            },
        }
        await emitOne(client)
        assert.equal(
            client.prompts.length,
            0,
            "a missed diagnostic is a smaller harm than retargeting a user's session",
        )
    })
})

// ============================================================================
// SHOULD-FIX 3(a)/(b) — a failed or exhausted walk is UNRESOLVED, never a root
// ============================================================================

describe("CP-058 L4 fix — parent id from an SDK result", () => {
    it("an ERROR TUPLE throws — it is a failed lookup, not a root", () => {
        // The SDK reports 404 by RETURNING `{error}`. `(result?.data ?? result)?.parentID ?? null`
        // turned that into a clean null, which reads as "the host says there is no parent".
        assert.throws(() => parentIdFromSessionGet({ error: { status: 404 } }, "ses_x"), /lookup failed/)
    })

    it("a result with no data throws", () => {
        assert.throws(() => parentIdFromSessionGet(undefined, "ses_x"), /no data/)
    })

    it("CONTROL: a genuine root returns null", () => {
        assert.equal(parentIdFromSessionGet({ data: { id: "ses_root" } }, "ses_root"), null)
    })

    it("CONTROL: a child returns its parent", () => {
        assert.equal(
            parentIdFromSessionGet({ data: { id: "ses_kid", parentID: "ses_root" } }, "ses_kid"),
            "ses_root",
        )
    })
})

describe("CP-058 L4 fix — ancestry resolution is EARNED", () => {
    beforeEach(() => resetBasisNoticeLedger())

    it("DEPTH EXHAUSTION is unresolved, not the deepest ancestor reached", async () => {
        // A chain longer than the bound previously exited the loop normally with `resolved: true`,
        // reporting node 16 as the owner though no root was ever observed.
        const deepChain = async (id: string) => `n${Number(id.slice(1)) + 1}`
        const r = await resolveOwnerSessionId("n0", deepChain)
        assert.equal(r.resolved, false, "running out of budget is not finding a root")
        assert.equal(r.ownerSessionId, "n0", "fall back to the raiser")
    })

    it("CONTROL: a chain WITHIN the bound still resolves to its root", async () => {
        const parents: Record<string, string | null> = { c: "b", b: "a", a: null }
        const r = await resolveOwnerSessionId("c", async (id) => parents[id] ?? null)
        assert.equal(r.resolved, true)
        assert.equal(r.ownerSessionId, "a")
    })

    it("an SDK error tuple reaches the unresolved path through the real reader", async () => {
        const r = await resolveOwnerSessionId("ses_kid", async (id) =>
            parentIdFromSessionGet({ error: { status: 404 } }, id),
        )
        assert.equal(r.resolved, false)
        assert.equal(r.ownerSessionId, "ses_kid")
    })
})

// ============================================================================
// RECORD (iv) — the `/icm context` USE SITE of the first-reading gate
// ============================================================================
//
// The gate is wired into two consumers. Topology's wiring is covered by the adapter group in
// `cp058-l4b-notices-and-gates.test.ts`; `/icm context`'s wiring (`context.ts:472-473` feeding
// `:484`) was NOT — and a mutation removing it there survived all 4,073 tests. Same gap class as
// the (a)/(b) survivors, one consumer over: a gate tested only at its helper is not tested where
// it is used.

describe("CP-058 L4 fix — the first-reading gate holds at the /icm context use site", () => {
    const READING = "a1"

    async function contextSession(): Promise<{ state: any; messages: any[] }> {
        const { registry } = await injectedModernRegistry()
        const state: any = createSessionState(registry)
        state.sessionId = "ses_t"
        const messages: any[] = [
            {
                info: { id: "u1", sessionID: "ses_t", role: "user", time: { created: 100 } },
                parts: [
                    { id: "u1a", type: "text", messageID: "u1", sessionID: "ses_t", text: "OPENING" },
                ],
            },
            {
                info: {
                    id: READING,
                    sessionID: "ses_t",
                    role: "assistant",
                    time: { created: 200 },
                    providerID: INJECTED_OPUS_IDENTITY.providerId,
                    modelID: INJECTED_OPUS_IDENTITY.modelId,
                    tokens: { input: 52_000, output: 100, cache: { read: 0, write: 0 } },
                },
                parts: [
                    { id: "a1t", type: "text", messageID: READING, sessionID: "ses_t", text: "reply" },
                    { type: "step-finish", id: "sf1", messageID: READING, sessionID: "ses_t" },
                ],
            },
        ]
        state.ordinaryRequestObservations.set(READING, {
            providerId: INJECTED_OPUS_IDENTITY.providerId,
            modelId: INJECTED_OPUS_IDENTITY.modelId,
            apiModelId: INJECTED_OPUS_IDENTITY.apiModelId,
        })
        return { state, messages }
    }

    it("Opus reading, LEGACY basis → the split is withheld and NAMES the mismatch", async () => {
        const { state, messages } = await contextSession()
        const breakdown: any = analyzeTokens(state, messages)
        assert.equal(
            breakdown.splitUnavailable,
            FIXED_TIER_CAUSES.endpointBasisMismatch,
            "the cross-basis subtraction must be refused here exactly as it is in topology",
        )
    })

    it("CONTROL: Opus reading, OPUS basis → the split is available", async () => {
        const { state, messages } = await contextSession()
        establishTestOrdinaryEpoch(state, INJECTED_OPUS_IDENTITY as any)
        state.modelLimitsFor = { ...INJECTED_OPUS_IDENTITY }
        const breakdown: any = analyzeTokens(state, messages)
        assert.notEqual(
            breakdown.splitUnavailable,
            FIXED_TIER_CAUSES.endpointBasisMismatch,
            "a session must be able to subtract text it measured under its own counter",
        )
    })
})

// ============================================================================
// SHOULD-FIX 3(c) — ACTUAL use, not selection
// ============================================================================

describe("CP-058 L4 fix — the disclosure waits for actual counting", () => {
    beforeEach(() => resetBasisNoticeLedger())

    const counter = () =>
        createOrdinaryBodyCounter(
            { profileId: "use-probe", algorithmRevision: "1", assetId: "asset-use-probe" },
            (t: string) => t.length,
        )

    it("a selected-but-unused basis has NOT been used", () => {
        // Astra's case: accounting and overflow disabled, no tool outputs, zero calls through the
        // selected counter — and the notice still announced "ICM is counting…".
        assert.equal(hasCounterBeenUsed("use-probe"), false)
    })

    it("a real count through `countBody` marks it", () => {
        countBody(counter(), "some body text")
        assert.equal(hasCounterBeenUsed("use-probe"), true)
    })

    it("a FAILED count still marks it — the basis shaped what the user sees", () => {
        const thrower = createOrdinaryBodyCounter(
            { profileId: "fail-probe", algorithmRevision: "1", assetId: "asset-fail-probe" },
            () => {
                throw new Error("boom")
            },
        )
        assert.throws(() => countBody(thrower, "x"))
        assert.equal(
            hasCounterBeenUsed("fail-probe"),
            true,
            "a withheld amount whose cause IS the basis is still that basis doing the session's work",
        )
    })

    it("CONTROL: marking one profile does not mark another", () => {
        markCounterUsed("profile-a")
        assert.equal(hasCounterBeenUsed("profile-a"), true)
        assert.equal(hasCounterBeenUsed("profile-b"), false)
    })

    // --- the gate AT ITS USE SITE, not just the predicate ---------------------------------

    const ingressState = () => {
        const state: any = createSessionState()
        state.sessionId = "ses_solo"
        // A current request whose basis is the legacy fallback: status `unqualified`, i.e. a model
        // that WOULD be disclosed. The only variable left is whether anything counted.
        state.modelLimitsFor = { providerId: "openai", modelId: "gpt-6-astra", apiModelId: null }
        return state
    }
    const soloClient = { session: { get: async () => ({ data: { id: "ses_solo" } }) } }

    it("a transform that counted NOTHING creates no notice", async () => {
        // Astra's reproduction: accounting and overflow disabled, no tool outputs, zero calls
        // through the selected counter — and it still announced "ICM is counting…".
        await noteBasisUseAtIngress(soloClient, ingressState(), "ses_solo", noopLogger, "probe")
        assert.equal(
            takeUnattemptedBasisNotices().length,
            0,
            "selecting a counter is not using one",
        )
    })

    it("CONTROL: once that basis actually counts, the notice is created", async () => {
        const state = ingressState()
        // A real count through the counter this session would select.
        countBody(state.ordinaryCounters.legacy, "some body")
        await noteBasisUseAtIngress(soloClient, state, "ses_solo", noopLogger, "probe")
        assert.equal(takeUnattemptedBasisNotices().length, 1)
    })
})

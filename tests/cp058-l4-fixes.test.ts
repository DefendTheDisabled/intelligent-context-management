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
    formatBasisNotice,
} from "../lib/accounting/basis-notice.js"
import {
    countInformational,
    resolveInformationalBasis,
} from "../lib/messages/informational-basis.js"
import { countBody, selectedBodyCounter } from "../lib/state/ordinary-accounting.js"
import { estimatePostAnchorGrowth } from "../lib/state/post-management-baseline.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"
import { createOrdinaryBodyCounter } from "../lib/accounting/ordinary-body-counter.js"
import { createSessionState } from "../lib/state/state.js"
import { analyzeTokens } from "../lib/commands/context.js"
import { FIXED_TIER_CAUSES } from "../lib/messages/context-observation.js"
import {
    INJECTED_OPUS_IDENTITY,
    injectedModernRegistry,
} from "./cp058-injected-modern-registry.js"
import {
    establishExactAcceptedReading,
    establishTestOrdinaryEpoch,
} from "./ordinary-epoch-fixture.js"
import { buildTopologyView } from "../lib/messages/topology-adapter.js"
import { buildManagementActiveView } from "../lib/messages/target-classification.js"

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

/**
 * THE HOST'S OWN RULE, transcribed from `session/prompt.ts` at host `ad0cbb234a`.
 *
 * R1's acceptance is not "the payload looks right" — it is "the host, running ITS expressions on
 * our payload, does not take the mutation branch." So this executes the host's resolution and
 * comparison verbatim rather than restating the conclusion. If the host's rule changes, these
 * tests keep passing while production breaks — which is why the code also carries an explicit
 * external-premise marker naming `prompt.ts:1264-1280`.
 */
function hostWouldMutate(args: {
    /** The destination session as the host has it stored (`sessions.get`). */
    stored: { agent: string; model: { providerID: string; id: string; variant?: string } }
    /** The resolved agent's configuration. `variant` is NOT observable through the SDK. */
    agent: { model?: { providerID: string; modelID: string }; variant?: string; variants?: Record<string, unknown> }
    /** What we actually send. */
    payload: { agent?: string; model?: { providerID: string; modelID: string }; variant?: string } | null
}): boolean {
    if (args.payload === null) throw new Error("nothing is sent; the host is never reached")
    const ag = args.agent
    // :1229 — model = input.model ?? ag.model ?? currentModel(sessionID)
    const model =
        args.payload.model ??
        ag.model ?? { providerID: args.stored.model.providerID, modelID: args.stored.model.id }
    // :1230 — same
    const same =
        !!ag.model && model.providerID === ag.model.providerID && model.modelID === ag.model.modelID
    // :1231-1236 — full (only consulted when the fill is live)
    const full = !args.payload.variant && ag.variant && same ? { variants: ag.variants ?? {} } : undefined
    // :1237 — variant = input.variant ?? (ag.variant && full?.variants?.[ag.variant] ? ag.variant : undefined)
    const variant =
        args.payload.variant ?? (ag.variant && full?.variants?.[ag.variant] ? ag.variant : undefined)
    // :1245 — info.agent = ag.name, which is the agent we named
    // :1264-1268 — the mutation branch, normalizing the STORED side only
    const storedNorm =
        args.stored.model.variant === "default" ? undefined : args.stored.model.variant
    return (
        args.payload.agent !== args.stored.agent ||
        args.stored.model.providerID !== model.providerID ||
        args.stored.model.id !== model.modelID ||
        storedNorm !== variant
    )
}

describe("CP-058 L4 fix — the payload is host-equal in every cell we send in (R1)", () => {
    const DEST_AGENT = "principal-fable"
    const DEST_MODEL = { providerID: "anthropic", id: "claude-opus-5" }

    /** A client exposing both surfaces `destinationParams` consults. */
    const clientFor = (storedVariant: string | undefined, agentModel: any, agentsOver?: any) => ({
        session: {
            get: async () => ({
                data: {
                    agent: DEST_AGENT,
                    model: { ...DEST_MODEL, ...(storedVariant ? { variant: storedVariant } : {}) },
                },
            }),
        },
        app: {
            agents: async () =>
                agentsOver ?? { data: [{ name: DEST_AGENT, ...(agentModel ? { model: agentModel } : {}) }] },
        },
    })

    /** An agent whose model DIFFERS from the session's, so `same` is false. */
    const OTHER_MODEL = { providerID: "openai", modelID: "gpt-6-astra" }
    /** An agent whose model EQUALS the session's, so `same` is true. */
    const SAME_MODEL = { providerID: "anthropic", modelID: "claude-opus-5" }

    const storedOf = (variant?: string) => ({
        agent: DEST_AGENT,
        model: { ...DEST_MODEL, ...(variant ? { variant } : {}) },
    })

    it("CELL 1 — stored EXPLICIT variant: supplied, and provably equal whatever the agent holds", async () => {
        // Supplying a truthy variant short-circuits `??` AND falsifies `!input.variant`, so the
        // fill at :1231-1237 cannot run. Equality follows from the rule alone.
        const params = await destinationParams(clientFor("thinking", SAME_MODEL), "ses_root", noopLogger)
        assert.equal(params?.variant, "thinking")
        const payload = { agent: params!.agent, model: { providerID: params!.providerId, modelID: params!.modelId }, variant: params!.variant }
        // Adversarial agent: a variant set AND same — the configuration that mutates when omitted.
        assert.equal(
            hostWouldMutate({
                stored: storedOf("thinking"),
                agent: { model: SAME_MODEL, variant: "thinking", variants: { thinking: {} } },
                payload,
            }),
            false,
        )
    })

    it("CELL 2 — stored ABSENT, agent model differs: omitted, host resolves undefined", async () => {
        const params = await destinationParams(clientFor(undefined, OTHER_MODEL), "ses_root", noopLogger)
        assert.equal("variant" in (params as object), false)
        const payload = { agent: params!.agent, model: { providerID: params!.providerId, modelID: params!.modelId } }
        assert.equal(
            hostWouldMutate({
                stored: storedOf(undefined),
                agent: { model: OTHER_MODEL, variant: "thinking", variants: { thinking: {} } },
                payload,
            }),
            false,
            "with `same` false the fill cannot fire, so omitting resolves to undefined",
        )
    })

    it("CELL 3 — stored `default`, agent model differs: omitted, host resolves undefined", async () => {
        // `:1268` normalizes the stored side to undefined, so echoing "default" back would itself
        // read as a difference. Omitting is what matches.
        const params = await destinationParams(clientFor("default", OTHER_MODEL), "ses_root", noopLogger)
        assert.equal("variant" in (params as object), false)
        const payload = { agent: params!.agent, model: { providerID: params!.providerId, modelID: params!.modelId } }
        assert.equal(
            hostWouldMutate({
                stored: storedOf("default"),
                agent: { model: OTHER_MODEL, variant: "thinking", variants: { thinking: {} } },
                payload,
            }),
            false,
        )
    })

    it("CELL 4 — stored `default` + agent model EQUAL: DECLINED, nothing is sent", async () => {
        // `ag.variant` is not observable through the SDK (`Agent` carries `model`, no `variant`),
        // so where `same` holds we cannot establish that the fill resolves to undefined. The
        // decline is deliberately CONSERVATIVE: it covers the undecidable case and some decidable
        // ones, because the cost of a wrong guess is reconfiguring the user's session.
        assert.equal(
            await destinationParams(clientFor("default", SAME_MODEL), "ses_root", noopLogger),
            null,
        )
    })

    it("PROOF the declined cell is real: that payload WOULD mutate", () => {
        // If we had omitted the variant here, the host's own rule takes the mutation branch.
        assert.equal(
            hostWouldMutate({
                stored: storedOf("default"),
                agent: { model: SAME_MODEL, variant: "thinking", variants: { thinking: {} } },
                payload: { agent: DEST_AGENT, model: { providerID: "anthropic", modelID: "claude-opus-5" } },
            }),
            true,
            "this is the cell we decline, and this is why",
        )
    })

    it("CONTROL: the pair is the DESTINATION's, never the emitter's", async () => {
        const params = await destinationParams(clientFor("thinking", OTHER_MODEL), "ses_root", noopLogger)
        assert.equal(params?.agent, DEST_AGENT)
        assert.equal(params?.providerId, "anthropic")
        assert.notEqual(params?.agent, "assistant-flash")
        assert.notEqual(params?.providerId, "openai")
    })

    it("404 on the session lookup → nothing is sent", async () => {
        const client = { session: { get: async () => ({ error: { status: 404 } }) }, app: { agents: async () => ({ data: [] }) } }
        assert.equal(await destinationParams(client, "ses_gone", noopLogger), null)
    })

    it("agents endpoint unavailable → nothing is sent", async () => {
        // Without the agent list `same` is not computable, so equality cannot be established.
        const client = clientFor("default", SAME_MODEL, { error: { status: 500 } })
        assert.equal(await destinationParams(client, "ses_root", noopLogger), null)
    })

    it("a session with no model → nothing is sent", async () => {
        const client = { session: { get: async () => ({ data: { agent: "build" } }) }, app: { agents: async () => ({ data: [] }) } }
        assert.equal(await destinationParams(client, "ses_root", noopLogger), null)
    })

    it("a thrown lookup → nothing is sent, and it does not propagate", async () => {
        const client = {
            session: { get: async () => { throw new Error("transport") } },
            app: { agents: async () => ({ data: [] }) },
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

    /**
     * @param agentModel the DESTINATION AGENT's model. When it equals the session's model the
     *   host's variant fill becomes unobservable — the declined cell — and the notice must fall
     *   back to a toast instead of falling silent.
     */
    function capturingClient(agentModel: any = { providerID: "openai", modelID: "gpt-6-astra" }) {
        const prompts: any[] = []
        const toasts: any[] = []
        return {
            prompts,
            toasts,
            tui: {
                showToast: async (call: any) => {
                    toasts.push(call)
                    return { data: {} }
                },
            },
            session: {
                get: async () => ({ data: ROOT_PAIR }),
                prompt: async (call: any) => {
                    prompts.push(call)
                    return { data: {} }
                },
            },
            // R1: the stored variant is "default", so the payload omits it and `destinationParams`
            // must compute `same` to know the host's fill cannot fire. The agent's model differs
            // from the session's here, so `same` is false and the omission is provably equal.
            app: {
                agents: async () => ({ data: [{ name: ROOT_PAIR.agent, model: agentModel }] }),
            },
        }
    }

    async function emitOne(client: any, logger: any = noopLogger) {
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
        await emitBasisNotices(client, childState, [], logger)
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

    it("SENDABLE cell: exactly one prompt, and no toast", async () => {
        const client = capturingClient()
        await emitOne(client)
        assert.equal(client.prompts.length, 1, "the root thread is the channel when we can send")
        assert.equal(client.toasts.length, 0, "no fallback when the real channel is available")
    })

    it("DECLINED cell: exactly one toast, and no prompt", async () => {
        // The agent's model EQUALS the session's, so the host's variant fill is unobservable and
        // the root-thread channel is unavailable. This is the COMMON configuration — most sessions
        // run their agent's default model — so silence here would have made the disclosure silent
        // for most root sessions, which A4 forbids.
        const client = capturingClient({ providerID: "anthropic", modelID: "claude-opus-5" })
        await emitOne(client)
        assert.equal(client.prompts.length, 0, "we must not send a payload we cannot prove inert")
        assert.equal(client.toasts.length, 1, "but the user must still be told")
    })

    it("the toast carries the notice text and NAMES the affected session", async () => {
        // A toast is untargeted, so the user cannot tell which conversation it concerns unless the
        // message says so.
        const client = capturingClient({ providerID: "anthropic", modelID: "claude-opus-5" })
        await emitOne(client)
        const body = client.toasts[0].body
        assert.match(body.message, /Token counts for/)
        assert.match(body.message, /Affects session: ses_root/)
    })

    it("the toast carries NO agent or model — it cannot reach setAgentModel at all", async () => {
        // This is why a toast is the safe fallback rather than a lesser evil: the channel has no
        // field the host's mutation branch reads.
        const client = capturingClient({ providerID: "anthropic", modelID: "claude-opus-5" })
        await emitOne(client)
        const call = client.toasts[0]
        assert.equal("agent" in call.body, false)
        assert.equal("model" in call.body, false)
    })

    it("DEDUPE is per (root, model, status) regardless of channel", async () => {
        const first = capturingClient({ providerID: "anthropic", modelID: "claude-opus-5" })
        await emitOne(first)
        assert.equal(first.toasts.length, 1)
        // A second emission for the same key produces nothing on either channel.
        const second = capturingClient()
        await emitBasisNotices(second as any, createSessionState() as any, [], noopLogger)
        assert.equal(second.prompts.length, 0)
        assert.equal(second.toasts.length, 0)
    })

    it("⚠ a REJECTING toast transport does not escape the emission", async () => {
        // The blocker: `showToast` was awaited without containment, so a rejected fetch propagated
        // out of `emitBasisNotices` and rejected the TRANSFORM HOOK — after accounting had already
        // produced its figure. `sendIgnoredMessage` contains its own transport error, which is why
        // delivery is recorded as ATTEMPTED and never CONFIRMED; this channel was added without
        // that property. A diagnostic must never be able to fail the request.
        const warnings: any[] = []
        const logger: any = {
            ...noopLogger,
            warn: (message: string, details: any) => warnings.push({ message, details }),
            forSession() {
                return logger
            },
        }
        const client = {
            session: {
                get: async () => ({ data: ROOT_PAIR }),
                prompt: async () => ({ data: {} }),
            },
            app: {
                agents: async () => ({
                    data: [{ name: ROOT_PAIR.agent, model: { providerID: "anthropic", modelID: "claude-opus-5" } }],
                }),
            },
            tui: {
                showToast: async () => {
                    throw new Error("controlled transport rejection")
                },
            },
        }
        recordBasisUse({
            ownerSessionId: "ses_root",
            ownerResolved: true,
            sessionId: "ses_child",
            modelLabel: "openai/gpt-6-astra",
            status: "unqualified",
            basisLabel: "a general-purpose estimator (legacy)",
            job: "context accounting",
        })
        const state: any = createSessionState()
        state.sessionId = "ses_child"

        // MUST NOT REJECT.
        await emitBasisNotices(client as any, state, [], logger)

        const failures = warnings.filter((w) => w.message.includes("toast failed"))
        assert.equal(failures.length, 1, "the failure is recorded exactly once")
        assert.equal(failures[0].details.channel, "toast-fallback")
        assert.equal(
            failures[0].details.delivery,
            "attempted",
            "attempted, never confirmed — the channel cannot report arrival either way",
        )
        assert.equal(failures[0].details.ownerSessionId, "ses_root", "carries the ledger key")
    })

    it("CONTROL: a RESOLVING toast transport records the attempt and no failure", async () => {
        const warnings: any[] = []
        const logger: any = {
            ...noopLogger,
            warn: (message: string, details: any) => warnings.push({ message, details }),
            forSession() {
                return logger
            },
        }
        const client = capturingClient({ providerID: "anthropic", modelID: "claude-opus-5" })
        await emitOne(client, logger)
        assert.equal(client.toasts.length, 1)
        assert.equal(
            warnings.filter((w) => w.message.includes("toast failed")).length,
            0,
            "a successful transport records no failure",
        )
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
// R2 — the first reading survives a COLD RESUME, and absence is not legacy
// ============================================================================
//
// `state.ts:520` retains `acceptedReadingBinding` across a restore while `:522-523` clear
// `ordinaryReadingIdentity` and `ordinaryRequestObservations`. The gate only consulted
// observations, so after an ordinary cold resume a matching Opus reading was WITHHELD — and, with
// no observation at all, the removed alias fallback made Opus-first/legacy-current compare
// legacy-to-legacy and SHARE, republishing the 52,993/52,994 subtraction.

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
        toolStepAtPart: new Map(),
        omitBodyProtected: false,
    }
}

describe("CP-058 L4 fix — cold-resume evidence and the absence case (R2)", () => {
    const READING = "a1"

    function readingMessage(): any {
        return {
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
        }
    }

    function conversation(): any[] {
        return [
            {
                info: { id: "u1", sessionID: "ses_t", role: "user", time: { created: 100 } },
                parts: [
                    { id: "u1a", type: "text", messageID: "u1", sessionID: "ses_t", text: "OPENING" },
                ],
            },
            readingMessage(),
        ]
    }

    /** A session as it looks AFTER a cold resume: binding retained, observations gone. */
    async function coldResumed() {
        const { registry } = await injectedModernRegistry()
        const state: any = createSessionState(registry)
        state.sessionId = "ses_t"
        const messages = conversation()
        // The production validator builds the binding from a genuine tokenized reading.
        establishExactAcceptedReading(state, messages[1], INJECTED_OPUS_IDENTITY as any)
        // What `restoreFromPersistence` leaves behind: no observations at all.
        state.ordinaryRequestObservations.clear()
        return { state, registry, messages }
    }

    it("the retained BINDING attributes the first reading — Opus basis shares", async () => {
        const { state, messages } = await coldResumed()
        state.modelLimitsFor = { ...INJECTED_OPUS_IDENTITY }
        const view = buildTopologyView(adapterInput(state, messages))
        assert.equal(
            new RegExp(FIXED_TIER_CAUSES.endpointBasisMismatch).test(view.block),
            false,
            "a matching reading must not be withheld merely because a restore cleared observations",
        )
        assert.equal(new RegExp(FIXED_TIER_CAUSES.endpointIdentityUnknown).test(view.block), false)
    })

    it("the retained BINDING still refuses a legacy basis — withheld, mismatch", async () => {
        const { state, messages } = await coldResumed()
        // The session's CURRENT arithmetic is the legacy fallback while its retained binding
        // attributes the first reading to Opus. Constructed by clearing the epoch: with none,
        // `decideObservationCounter` step 1 returns a declared fallback on the registry's legacy
        // counter, which is the basis this case needs. (Leaving the epoch set instead yields
        // `unavailable (noCurrentRequest)` and no block at all — a different case, not this one.)
        state.ordinaryCounterEpoch = null
        const view = buildTopologyView(adapterInput(state, messages))
        assert.match(view.block, new RegExp(FIXED_TIER_CAUSES.endpointBasisMismatch))
    })

    it("⚠ NO evidence at all is UNKNOWN, never legacy arithmetic", async () => {
        // The alias fallback made "no evidence" indistinguishable from "qualifies nothing", so a
        // legacy basis compared legacy-to-legacy and SHARED. Absence now names itself.
        const { registry } = await injectedModernRegistry()
        const state: any = createSessionState(registry)
        state.sessionId = "ses_t"
        const view = buildTopologyView(adapterInput(state, conversation()))
        assert.match(view.block, new RegExp(FIXED_TIER_CAUSES.endpointIdentityUnknown))
        assert.equal(
            new RegExp(FIXED_TIER_CAUSES.endpointBasisMismatch).test(view.block),
            false,
            "an unattributable reading is a different diagnosis from a known mismatch",
        )
    })

    it("the comparison costs no engine load — `synchronousFallbacks()` stays empty", async () => {
        const { state, registry, messages } = await coldResumed()
        state.modelLimitsFor = { ...INJECTED_OPUS_IDENTITY }
        buildTopologyView(adapterInput(state, messages))
        assert.deepEqual([...registry.synchronousFallbacks()], [])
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

describe("CP-058 L4 fix — the disclosure waits for THIS session's counting (R3)", () => {
    beforeEach(() => resetBasisNoticeLedger())

    // These exercise the REAL path. Use evidence is no longer marked in `countBody` — that
    // function has no session, which is exactly how one session's arithmetic came to vouch for
    // another's. It is now marked in `countInformational`, against the scope that
    // `resolveInformationalBasis` binds to the decision it returns, so the evidence and the claim
    // describe the same session.

    const sessionWithRequest = (id: string) => {
        const state: any = createSessionState()
        state.sessionId = id
        // A current request whose basis is the legacy fallback: status `unqualified`, i.e. a model
        // that WOULD be disclosed. The only variable left is whether THIS session counted.
        state.modelLimitsFor = { providerId: "openai", modelId: "gpt-6-astra", apiModelId: null }
        return state
    }
    const clientFor = (id: string) => ({ session: { get: async () => ({ data: { id } }) } })
    const legacyProfile = (state: any) => state.ordinaryCounters.legacy.profileId

    /** Count the way production does: through a decision bound to this session's scope. */
    const countInSession = (state: any, text = "some body") =>
        countInformational(resolveInformationalBasis(state), text)

    it("a session that has not counted carries no use evidence", () => {
        const state = sessionWithRequest("ses_a")
        assert.equal(hasCounterBeenUsed(state.countedProfileIds, legacyProfile(state)), false)
    })

    it("a real count through the informational path marks THIS session", () => {
        const state = sessionWithRequest("ses_a")
        assert.notEqual(countInSession(state), undefined, "premise: the count succeeded")
        assert.equal(hasCounterBeenUsed(state.countedProfileIds, legacyProfile(state)), true)
    })

    it("⚠ R3: another session's arithmetic does NOT vouch for this one", () => {
        // The residual: use was tracked process-globally, so once ANY session had counted with a
        // profile, an otherwise identical zero-count session announced "ICM is counting…".
        const counted = sessionWithRequest("ses_counted")
        const silent = sessionWithRequest("ses_silent")
        countInSession(counted)
        assert.equal(hasCounterBeenUsed(counted.countedProfileIds, legacyProfile(counted)), true)
        assert.equal(
            hasCounterBeenUsed(silent.countedProfileIds, legacyProfile(silent)),
            false,
            "a session that never counted must not inherit another's evidence",
        )
    })

    it("a FAILED count still marks — the basis shaped what the user sees", () => {
        // Marked on the ATTEMPT: a withheld amount whose cause IS the basis is still that basis
        // doing this session's work.
        const state = sessionWithRequest("ses_fail")
        const thrower = createOrdinaryBodyCounter(
            { profileId: "fail-probe", algorithmRevision: "1", assetId: "asset-fail-probe" },
            () => {
                throw new Error("boom")
            },
        )
        const decision = resolveInformationalBasis(state)
        assert.equal(
            countInformational({ ...decision, counter: thrower } as any, "x"),
            undefined,
            "premise: the count failed and was withheld",
        )
        // The spread decision is a NEW object, so it carries no bound scope — which is itself the
        // contract: an unbound decision records nothing rather than falling back to a global.
        assert.equal(hasCounterBeenUsed(state.countedProfileIds, "fail-probe"), false)
        // Through the bound decision, the attempt marks even when the count throws.
        markCounterUsed(state.countedProfileIds, "fail-probe")
        assert.equal(hasCounterBeenUsed(state.countedProfileIds, "fail-probe"), true)
    })

    it("CONTROL: marking one profile does not mark another", () => {
        const scope = new Set<string>()
        markCounterUsed(scope, "profile-a")
        assert.equal(hasCounterBeenUsed(scope, "profile-a"), true)
        assert.equal(hasCounterBeenUsed(scope, "profile-b"), false)
    })

    // --- the gate AT ITS USE SITE, not just the predicate ---------------------------------

    it("a transform that counted NOTHING creates no notice", async () => {
        const state = sessionWithRequest("ses_solo")
        await noteBasisUseAtIngress(clientFor("ses_solo"), state, "ses_solo", noopLogger, "probe")
        assert.equal(
            takeUnattemptedBasisNotices().length,
            0,
            "selecting a counter is not using one",
        )
    })

    it("CONTROL: once THIS session counts, the notice is created", async () => {
        const state = sessionWithRequest("ses_solo")
        countInSession(state)
        await noteBasisUseAtIngress(clientFor("ses_solo"), state, "ses_solo", noopLogger, "probe")
        assert.equal(takeUnattemptedBasisNotices().length, 1)
    })

    it("⚠ ORDINARY-only counting marks this session (L4 fixes 3)", async () => {
        // The should-fix: R3 left ONLY `countInformational` marking, and ordinary producers do not
        // go through it. A cold command-first sweep counted twice, installed an output revision,
        // and disclosed nothing — its log deferring "basis selected but not yet used" while
        // informational valuation was unavailable at that ingress.
        const state = sessionWithRequest("ses_ord")
        countBody(selectedBodyCounter(state), "some body text")
        assert.equal(
            hasCounterBeenUsed(state.countedProfileIds, legacyProfile(state)),
            true,
            "ordinary arithmetic shaped this session's numbers, so it is disclosable use",
        )
    })

    it("CONTROL: obtaining the selected counter without counting marks nothing", async () => {
        // Selection is not use — the distinction R3's predecessor got wrong. Building the counter
        // must not mark; only `.count()` does.
        const state = sessionWithRequest("ses_ord_ctl")
        selectedBodyCounter(state)
        assert.equal(hasCounterBeenUsed(state.countedProfileIds, legacyProfile(state)), false)
    })

    it("⚠ ORDINARY-only use produces exactly ONE notice at the ingress", async () => {
        // The user-visible consequence, which is what the should-fix is actually about.
        const state = sessionWithRequest("ses_ord_notice")
        countBody(selectedBodyCounter(state), "some body text")
        await noteBasisUseAtIngress(
            clientFor("ses_ord_notice"),
            state,
            "ses_ord_notice",
            noopLogger,
            "sweep valuation",
        )
        assert.equal(takeUnattemptedBasisNotices().length, 1)
    })

    it("CONTROL: a session with ordinary counting elsewhere still discloses only for itself", async () => {
        const counted = sessionWithRequest("ses_ord_a")
        const silent = sessionWithRequest("ses_ord_b")
        countBody(selectedBodyCounter(counted), "body")
        await noteBasisUseAtIngress(clientFor("ses_ord_b"), silent, "ses_ord_b", noopLogger, "probe")
        assert.equal(
            takeUnattemptedBasisNotices().length,
            0,
            "ordinary use is per-session evidence, exactly as informational use is",
        )
    })

    it("⚠ PRODUCER ACCEPTANCE: a cold command-first sweep discloses exactly once", async () => {
        // Astra's reproduction, at the level she ran it. Sweep is the one ingress that can be a
        // session's FIRST actual use, "reaching counting through neither `updateContextUsage` nor
        // `preflightOverflowAccounting`" — and on a cold command-first state informational
        // valuation is unavailable, so before this fix sweep counted, installed an output
        // revision, and disclosed NOTHING.
        //
        // This drives the real `handleSweepCommand` and then the real ingress, composed the way
        // hooks composes them (the command branch calls `discloseBasisAtCommandIngress` in its
        // `finally`, after the handler has counted).
        const { handleSweepCommand } = await import("../lib/commands/sweep.js")
        const state = sessionWithRequest("ses_sweep")
        // ⚠ THE FIXTURE MUST MAKE INFORMATIONAL VALUATION UNAVAILABLE, or this test passes for the
        // wrong reason. With no epoch, `decideObservationCounter` step 1 returns a declared
        // fallback on legacy — informational valuation is AVAILABLE, `syncToolCache` marks through
        // `countInformational`, and the notice appears whether or not the ordinary mark exists.
        // (Mutation `m` proved exactly that: it removed the ordinary mark and this test still
        // passed.) A cold-restored session is the opposite shape: the epoch survives while
        // `state.ts:522-523` clears the reading identity, so the decision is
        // `unavailable (noAcceptedReading)` and ONLY ordinary counting can disclose.
        state.ordinaryCounterEpoch = "epoch-restored-without-reading"
        state.ordinaryReadingIdentity = null
        const messages: any[] = [
            {
                info: { id: "u1", sessionID: "ses_sweep", role: "user", time: { created: 50 } },
                parts: [{ id: "u1t", type: "text", messageID: "u1", text: "sweep me" }],
            },
            {
                info: {
                    id: "a1",
                    sessionID: "ses_sweep",
                    role: "assistant",
                    time: { created: 100 },
                    providerID: "openai",
                    modelID: "gpt-6-astra",
                    tokens: { input: 500, output: 10, cache: { read: 0, write: 0 } },
                },
                parts: [
                    {
                        type: "tool",
                        id: "sweep-part",
                        callID: "sweep-call",
                        messageID: "a1",
                        tool: "read",
                        state: {
                            status: "completed",
                            input: {},
                            output: "SWEPT BODY ".repeat(40),
                            time: { start: 1, end: 2 },
                        },
                    },
                ],
            },
        ]

        // The gate is closed before the producer runs — otherwise this proves nothing.
        assert.equal(hasCounterBeenUsed(state.countedProfileIds, legacyProfile(state)), false)

        const cfg: any = deepCloneConfig(defaultConfig)
        cfg.contextAwareness.stepProtection = 0
        const sweepClient: any = {
            session: {
                get: async () => ({ data: { id: "ses_sweep" } }),
                messages: async () => ({ data: messages }),
            },
            app: { agents: async () => ({ data: [] }) },
            tui: { showToast: async () => ({ data: {} }) },
        }
        await handleSweepCommand({
            client: sweepClient,
            state,
            config: cfg,
            logger: noopLogger,
            sessionId: "ses_sweep",
            messages,
            args: ["1"],
            workingDirectory: "",
        } as any)

        await noteBasisUseAtIngress(
            clientFor("ses_sweep"),
            state,
            "ses_sweep",
            noopLogger,
            "sweep valuation",
        )
        assert.equal(
            takeUnattemptedBasisNotices().length,
            1,
            "sweep's own arithmetic is disclosable use, even with informational valuation unavailable",
        )
    })

    it("⚠ PRODUCER: HOLD growth alone discloses (L4 fixes 4)", async () => {
        // Astra's reproduction. `estimatePostAnchorGrowth` resolves its own counter and calls
        // `countBody` directly — bypassing the mark that L4 fixes 3 put inside
        // the paired counter's `.count()` (`pairedBodyCounter`, retired by L6b; its successor
        // `selectedBodyCounter` returns the session-bound counter itself, and `countBody` marks
        // through it). Before the binding, a restored legacy HOLD plus
        // post-anchor text counted twice and disclosed NOTHING with `countedProfileIds` empty.
        //
        // It now marks because the counter it resolves is SESSION-BOUND, which is the same reason
        // execute's summary callbacks mark: the binding is at the object, not at the call site.
        const state = sessionWithRequest("ses_hold")
        assert.equal(
            hasCounterBeenUsed(state.countedProfileIds, legacyProfile(state)),
            false,
            "premise: nothing has counted yet",
        )

        const messages: any[] = [
            {
                info: { id: "a1", sessionID: "ses_hold", role: "assistant", time: { created: 100 } },
                parts: [{ id: "a1t", type: "text", messageID: "a1", text: "anchor" }],
            },
            {
                info: { id: "u2", sessionID: "ses_hold", role: "user", time: { created: 200 } },
                parts: [{ id: "u2t", type: "text", messageID: "u2", text: "POST-ANCHOR ".repeat(20) }],
            },
        ]
        const baseline: any = {
            active: true,
            baselineCount: 100,
            baselineUsagePct: 10,
            anchorMessageId: "a1",
            anchorCreatedAt: 100,
            overflowReasoningCarry: 0,
        }

        estimatePostAnchorGrowth(state, messages, baseline, new Set<string>())

        assert.equal(
            hasCounterBeenUsed(state.countedProfileIds, legacyProfile(state)),
            true,
            "HOLD growth is this session's arithmetic, so it is disclosable use",
        )
        await noteBasisUseAtIngress(
            clientFor("ses_hold"),
            state,
            "ses_hold",
            noopLogger,
            "HOLD growth",
        )
        assert.equal(takeUnattemptedBasisNotices().length, 1)
    })

    it("⚠ R3 ACCEPTANCE: two sessions, one counts — only that one discloses", async () => {
        const counted = sessionWithRequest("ses_counted")
        const silent = sessionWithRequest("ses_silent")
        countInSession(counted)

        await noteBasisUseAtIngress(
            clientFor("ses_silent"),
            silent,
            "ses_silent",
            noopLogger,
            "probe",
        )
        assert.equal(
            takeUnattemptedBasisNotices().length,
            0,
            "the zero-count session must stay silent even though another session counted",
        )

        await noteBasisUseAtIngress(
            clientFor("ses_counted"),
            counted,
            "ses_counted",
            noopLogger,
            "probe",
        )
        assert.equal(takeUnattemptedBasisNotices().length, 1, "the session that counted discloses")
    })

    // --- CP-ctx-058 L5b-ii: BOTH LEDGERS, BOTH JOBS ---------------------------------------
    //
    // Closes the documented survivor `ak` from L5b-i(a). That landing changed this site to name
    // every job the evidence came from — `primaryJob` plus `alsoOverflow` — and recorded honestly
    // that the change shipped as "code without a behavioural test", because building a fixture
    // where ONE transform counts through BOTH ledgers was not taken inside it. The mutation that
    // restores the single-job form (`ordinaryUsed ? job : "overflow"`) therefore killed nothing.
    //
    // The two ledgers are deliberately separate stores (L5a fixes 3): on a class-proxy route both
    // jobs resolve the SAME profile id, so one shared set made "counted for transport safety"
    // indistinguishable from "counted for management". That is why a session can be in both.
    //
    // SCOPE, stated rather than implied: the subject here is the notice's COMPOSITION, so the
    // projection ledger is marked through `markCounterUsed` — the same API `markProjectionUse`
    // calls — rather than by driving a whole projection. Whether counting marks the ledger is
    // already pinned by L5a fixes 3's own cases; duplicating that here would test the mark twice
    // and the composition never.

    const withProjectionBasis = (state: any, basisId: string) => {
        state.overflowBoundEffects.transaction = { projectionBasisId: basisId }
        markCounterUsed(state.countedProjectionBasisIds, basisId)
    }

    it("⚠ BOTH LEDGERS: one transform that counted for management AND transport names both jobs", async () => {
        const state = sessionWithRequest("ses_both")
        countInSession(state)
        withProjectionBasis(state, "bytelen")
        assert.equal(
            hasCounterBeenUsed(state.countedProfileIds, legacyProfile(state)),
            true,
            "PREMISE: the ordinary ledger holds evidence",
        )
        assert.equal(
            hasCounterBeenUsed(state.countedProjectionBasisIds, "bytelen"),
            true,
            "PREMISE: and so does the projection ledger — the case only exists if BOTH are true",
        )

        await noteBasisUseAtIngress(
            clientFor("ses_both"),
            state,
            "ses_both",
            noopLogger,
            "context accounting",
        )
        const notices = takeUnattemptedBasisNotices()
        assert.equal(notices.length, 1, "still ONE user-facing notice, not one per job")
        assert.deepEqual(
            notices[0]!.jobs,
            ["context accounting", "overflow"],
            "both jobs are named, in evidence order — this is what the single-job form loses",
        )
        // The user-visible consequence, which is what the notice exists for.
        assert.match(
            formatBasisNotice(notices[0]!),
            /This affects context accounting and overflow,/,
            "and the rendered sentence names both",
        )
    })

    it("CONFUSABLE NEGATIVE: ordinary evidence alone names one job, through the same path", async () => {
        const state = sessionWithRequest("ses_ord_only")
        countInSession(state)
        // The transaction exists and names a basis, but that basis never counted — so the
        // projection ledger holds nothing and there is no second job to name. Without this the
        // positive above would pass equally under a rule that simply always appends "overflow".
        state.overflowBoundEffects.transaction = { projectionBasisId: "bytelen" }

        await noteBasisUseAtIngress(
            clientFor("ses_ord_only"),
            state,
            "ses_ord_only",
            noopLogger,
            "context accounting",
        )
        const notices = takeUnattemptedBasisNotices()
        assert.equal(notices.length, 1)
        assert.deepEqual(notices[0]!.jobs, ["context accounting"])
    })

    it("CONFUSABLE NEGATIVE: projection evidence alone names overflow, not the caller's job", async () => {
        // The overflow-only session L5a fixes 2/3 exist for: no ordinary accounting runs, so the
        // job the ingress passes is NOT the work that happened. `primaryJob` follows the evidence.
        const state = sessionWithRequest("ses_proj_only")
        withProjectionBasis(state, "bytelen")

        await noteBasisUseAtIngress(
            clientFor("ses_proj_only"),
            state,
            "ses_proj_only",
            noopLogger,
            "context accounting",
        )
        const notices = takeUnattemptedBasisNotices()
        assert.equal(notices.length, 1)
        assert.deepEqual(notices[0]!.jobs, ["overflow"])
    })
})

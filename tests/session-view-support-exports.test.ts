import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import { resolveQueueCurrencyIdentity } from "../lib/messages/overflow-protection.js"
import { activeOutputFor, buildManagementActiveView } from "../lib/messages/target-classification.js"
import { checkSession, createSessionState } from "../lib/state/state.js"
import { __setPhysicalWriteForTests } from "../lib/state/persistence.js"
import type { ActiveRepresentationTable, WithParts } from "../lib/state/types.js"
import { seedCurrentOutputRepresentation } from "./output-authority-fixtures.js"

/**
 * Direct exercise of the currency, active-view and session-lifecycle exports.
 *
 * The three groups share one property worth stating: each has a FAIL-CLOSED or
 * SENTINEL branch that a happy-path caller never reaches, and that branch is the reason
 * the function exists. `resolveQueueCurrencyIdentity` must carry an empty reading identity
 * rather than scan; `activeOutputFor` must return `absent` rather than `undefined`; and
 * `checkSession` must reset only on a newer compaction. (v1's tool-time initializer and its
 * refused-sidecar throw left the 3.x line; see the note at the end of this file.)
 */

const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {} }
/**
 * A config carrying no overflow overrides, which exercises the documented
 * `?? DEFAULT_OVERFLOW_PROTECTION_CONFIG` fallback for the anthropic token factor.
 *
 * `contextAwareness` must be PRESENT: that fallback guards the `overflowProtection` key, not
 * its parent, so a bare `{}` throws before it is reached. Production config loading always
 * supplies the parent, so this is a fixture precondition rather than a missing guard.
 */
const noConfig: any = { contextAwareness: {} }

/**
 * A REAL user message. The text part is load-bearing rather than decorative:
 * `getLastUserMessage` skips any user message holding no non-ignored part, which an EMPTY
 * `parts: []` satisfies VACUOUSLY. A parts-less fixture is therefore silently skipped, and a
 * test expecting an empty provider would pass for the wrong reason (no message found) rather
 * than the intended one (message found, no model attached).
 *
 * CP-040 DR-1, recorded honestly rather than papered over: the selector now asks
 * `isIcmTurnBoundaryMessage`, which requires sessionID, agent AND model together. So
 * "message found, no model attached" is NO LONGER A REACHABLE STATE for this selector - a
 * message without a model is simply not a turn boundary. The `sessionID`/`agent` added below
 * make the model-BEARING fixtures selectable, which is what the positive controls need; the
 * model-less contrast case below now resolves empty via non-selection rather than via model
 * absence. The contrast still discriminates (the control resolves, the bare case does not),
 * but its isolation claim is weaker than it was, and that is a real consequence of DR-1
 * rather than a fixture defect: production user messages always carry a model.
 */
function userMessage(id: string, created: number, model?: Record<string, string>): WithParts {
    return {
        info: {
            id,
            sessionID: "ses_svs",
            role: "user",
            agent: "build",
            time: { created },
            ...(model ? { model } : {}),
        },
        parts: [{ type: "text", text: "hello" }],
    } as unknown as WithParts
}

function assistantMessage(id: string, created: number, parts: any[] = []): WithParts {
    return { info: { id, role: "assistant", time: { created } }, parts } as unknown as WithParts
}

/**
 * A native compaction event as OpenCode completes it (CP-ctx-068 R3 step 1): a user message
 * carrying the `compaction` part, then the finished assistant summary that names it as parent.
 */
function compactionMessage(id: string, created: number): WithParts[] {
    return [
        { info: { id: `${id}-user`, role: "user", time: { created: created - 1 } },
            parts: [{ id: `${id}-part`, type: "compaction", auto: false }] },
        { info: { id, role: "assistant", summary: true, finish: "stop", parentID: `${id}-user`, time: { created } },
            parts: [] },
    ] as unknown as WithParts[]
}

function toolPart(callID: string, id = `p_${callID}`) {
    return { type: "tool", id, tool: "read", callID, state: { status: "completed", output: "BODY" } }
}

// ---------------------------------------------------------------------------

describe("resolveQueueCurrencyIdentity", () => {
    const messages = [userMessage("u1", 100, { providerID: "openai", modelID: "gpt-5.5" })]

    it("names the ordinary counter by the reading's provenance", () => {
        // The discriminating pair. `measured` means a real provider usage reading anchors the
        // count; anything else is ICM's own estimate, and the queue's arithmetic must say which
        // so a plan is never valued in a currency it did not use.
        const measured = createSessionState()
        measured.contextAwareness.lastTokenCountProvenance = "measured"
        assert.equal(
            resolveQueueCurrencyIdentity(measured, noConfig, messages).ordinaryCounterId,
            "provider-usage",
        )

        const derived = createSessionState()
        derived.contextAwareness.lastTokenCountProvenance = "derived"
        assert.equal(
            resolveQueueCurrencyIdentity(derived, noConfig, messages).ordinaryCounterId,
            "icm-estimate",
        )
    })

    it("carries the bound reading, and an EMPTY identity when nothing is bound", () => {
        // Never a fresh scan. Note the sentinel differs from `bindPreparedQueue`'s `?? null`:
        // here the empty identity is carried and bind resolves the plan's projection base to
        // `current-active-view`, so the identity is simply never read in that case.
        const bound = createSessionState()
        ;(bound as any).overflowBoundEffects = {
            reading: { messageId: "m9", stepFinishPartId: "sf9", timeCreated: 900 },
            growthCharge: 0,
        }
        assert.deepEqual(resolveQueueCurrencyIdentity(bound, noConfig, messages).reading, {
            messageId: "m9",
            stepFinishPartId: "sf9",
            timeCreated: 900,
        })

        const unbound = createSessionState()
        assert.deepEqual(resolveQueueCurrencyIdentity(unbound, noConfig, messages).reading, {
            messageId: "",
            stepFinishPartId: "",
            timeCreated: 0,
        })
    })

    it("reads provider and model from the last user message", () => {
        const identity = resolveQueueCurrencyIdentity(
            createSessionState(),
            noConfig,
            [
                userMessage("u1", 100, { providerID: "anthropic", modelID: "claude-opus" }),
                assistantMessage("a1", 150),
                userMessage("u2", 200, { providerID: "openai", modelID: "gpt-5.5" }),
            ],
        )
        assert.equal(identity.provider, "openai", "the LAST user message, not the first")
        assert.equal(identity.model, "gpt-5.5")
    })

    it("falls back to empty strings rather than undefined when no model is attached", () => {
        // Written as a CONTRAST because the bare assertion cannot pass honestly on its own:
        // "" is also what you get when no user message is found at all, so the attached-model
        // case is the positive control proving the lookup works and isolating model absence
        // as the cause of the empty strings.
        const attached = resolveQueueCurrencyIdentity(createSessionState(), noConfig, [
            userMessage("u1", 100, { providerID: "openai", modelID: "gpt-5.5" }),
        ])
        assert.equal(attached.provider, "openai", "positive control: the lookup resolves")

        const bare = resolveQueueCurrencyIdentity(createSessionState(), noConfig, [
            userMessage("u1", 100),
        ])
        assert.equal(bare.provider, "", "same fixture, model absent")
        assert.equal(bare.model, "")
    })

    it("keeps the overflow counter id and the tokenizer name in agreement", () => {
        // An invariant rather than a pinned tokenizer: whichever counter resolves, the id is
        // that counter's kind under one prefix. A drift between the two would let a plan
        // record a currency name that no counter actually produced.
        const identity = resolveQueueCurrencyIdentity(createSessionState(), noConfig, messages)
        assert.equal(identity.overflowCounterId, `overflow-${identity.tokenizer}`)
        assert.ok(identity.tokenizer.length > 0, "a counter kind is always named")
    })
})

describe("buildManagementActiveView / activeOutputFor", () => {
    function messages(): WithParts[] {
        return [
            userMessage("u1", 50),
            assistantMessage("m1", 100, [toolPart("c1")]),
            assistantMessage("m2", 200, [toolPart("c2")]),
        ]
    }

    it("materializes a resolvable target and marks an unknown call ID absent", () => {
        const view = buildManagementActiveView(createSessionState(), messages(), [
            "c1",
            "not-a-real-call",
        ])

        const resolved: any = view.get("c1")
        assert.notEqual(resolved, undefined, "the target was built")
        assert.notEqual(resolved.kind, "absent", "a live raw tool call is not absent")

        const absent: any = view.get("not-a-real-call")
        assert.equal(absent.kind, "absent", "an unresolvable target is classified, not omitted")
    })

    it("dedupes a repeated call ID", () => {
        const view = buildManagementActiveView(createSessionState(), messages(), ["c1", "c1", "c2"])
        assert.equal(view.size, 2)
    })

    it("builds only what it was asked for, so the view is not a whole-session scan", () => {
        // AM-7: one fresh raw index per tool call and no per-target whole-session rescan. The
        // observable consequence is that a call ID present in raw but NOT requested is absent
        // from the table — which is exactly why `activeOutputFor` has to be total.
        const view = buildManagementActiveView(createSessionState(), messages(), ["c1"])
        assert.equal(view.has("c2"), false, "c2 is live in raw but was not requested")
    })

    it("activeOutputFor resolves an unbuilt target to absent/missing-target, never undefined", () => {
        // The totality contract: a consumer cannot silently skip the classification matrix by
        // forgetting a target. `missing-target` also distinguishes "the view was not built for
        // this" from a target the view WAS built for and found unresolvable.
        const view = buildManagementActiveView(createSessionState(), messages(), ["c1"])
        const missing = activeOutputFor(view, "c2") as any
        assert.equal(missing.kind, "absent")
        assert.equal(missing.callID, "c2")
        assert.equal(missing.reason, "missing-target")

        const built = activeOutputFor(view, "c1") as any
        assert.notEqual(built.kind, "absent", "a built entry is returned unchanged")
    })

    it("returns the view's own entry rather than substituting the sentinel", () => {
        // Built as a whole rather than mutated: `ActiveRepresentationTable` is read-only to
        // consumers by type, which is part of why the total accessor exists at all.
        // `fork-filtered`, not `compacted`: `TargetAbsentReason` admits exactly
        // missing-target | missing-parent | missing-part | fork-filtered, and the `any` here
        // was hiding a shape production cannot construct. The accessor-identity property this
        // test is for discriminates either way — but a fixture that cannot occur teaches the
        // next reader a union member that does not exist.
        const entry: any = { kind: "absent", callID: "cX", reason: "fork-filtered" }
        const view = new Map([["cX", entry]]) as ActiveRepresentationTable
        // A built-but-absent entry keeps ITS OWN reason. Collapsing every absence to
        // `missing-target` would erase the cause the reject templates derive from.
        assert.equal((activeOutputFor(view, "cX") as any).reason, "fork-filtered")
    })
})

describe("checkSession", () => {
    before(() => __setPhysicalWriteForTests(async () => {}))
    after(() => __setPhysicalWriteForTests(undefined as any))

    function seededState() {
        const state = createSessionState()
        state.sessionId = "ses_test"
        seedCurrentOutputRepresentation(state, { callId: "c-old" })
        state.lastCompaction = 100
        return state
    }

    it("resets on a compaction newer than the one already recorded", async () => {
        const state = seededState()
        await checkSession(state, noopLogger, [
            assistantMessage("a1", 150),
            ...compactionMessage("sum1", 500),
        ])

        assert.equal(state.lastCompaction, 500, "advances to the observed compaction")
        assert.equal(Object.keys(state.outputAuthority.outputs.revisions).length, 0, "stale management state was reset")
    })

    it("does not reset when the newest compaction is not newer than the recorded one", async () => {
        // The negative control, and the one that matters: re-observing the SAME compaction on
        // every subsequent step must not re-reset the session. A `>=` here would wipe live
        // management state on every step for the rest of the session.
        const state = seededState()
        await checkSession(state, noopLogger, compactionMessage("sum1", 100))

        assert.equal(state.lastCompaction, 100)
        assert.equal(Object.keys(state.outputAuthority.outputs.revisions).length, 1, "live state survives a re-observation")
    })

    it("leaves the step count untouched on both branches (CP-ctx-051 §4.4)", async () => {
        // CP-ctx-051 §4.4: `checkSession` no longer computes `currentStep` — a view-dependent
        // chronology cannot be derived here because compaction detection runs BEFORE required
        // raw-dependent migration and boundary-1 compression certification. The count moved to
        // the transform's pre-accounting snapshot stage (`state.currentStep = countSteps(...)`,
        // pinned to run after `deriveCurrentCompressionSnapshot` by
        // context-accounting-bootstrap.test.ts's "pins the full material transform order"
        // test). `checkSession` keeps ONLY compaction detection and reset; neither that logic
        // nor `resetOnCompaction` (lib/state/utils.ts) touches `currentStep`, on either branch.
        const withStep = (id: string, created: number): WithParts =>
            assistantMessage(id, created, [{ type: "step-start" }])

        const noCompaction = seededState()
        await checkSession(noCompaction, noopLogger, [withStep("a1", 150), withStep("a2", 160)])
        assert.equal(noCompaction.currentStep, 0, "untouched without a compaction")

        const withCompaction = seededState()
        await checkSession(withCompaction, noopLogger, [
            ...compactionMessage("sum1", 500),
            withStep("a2", 600),
        ])
        assert.equal(withCompaction.lastCompaction, 500)
        assert.equal(withCompaction.currentStep, 0, "untouched after a compaction reset too")
    })
})

// CP-ctx-074 S-31 (necessity recheck N1): v1's tool-time `ensureSessionInitialized` is removed from the 3.x
// line with the sidecar branches it served; its three cases stay in canonical v1. A v2 tool reads its
// session through the records bridge, which fails closed: host-v2-tool-bridge "C-7 failed execute read
// is pre-install refusal, keeps queue and settles retry protection", and region-persistence-v6's
// CoreRecordReadRefusal cases. Session state is the owner's (host-v2-activation enrollment cases).

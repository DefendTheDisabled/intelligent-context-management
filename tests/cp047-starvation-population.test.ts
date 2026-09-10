/**
 * CP-ctx-047 B3 — THE STARVATION FOOTER'S POPULATION, driven through REAL INJECTION.
 *
 * WHY THIS FILE EXISTS SEPARATELY FROM `cp047-starvation-footer.test.ts`. That file tests
 * `buildStarvationFooter`, which is a pure function of `(enabled, population)`, by handing it
 * `known(total, queued)` and `unknown(cause)` literals. Those tests are correct for what they
 * test and are left untouched. But B3's defects live entirely in the PRODUCER — the walk that
 * computes the population — so a renderer fed a hand-made answer could never observe them. The
 * whole 3,743-test suite passed identically with the defect present and with it fixed: a type-1
 * blind spot, not a near miss. Everything here therefore drives `insertManagementContext` and
 * reads the footer text that actually reaches the agent.
 *
 * WHAT WAS WRONG — three independent substitutions, all pushing the same way.
 *
 *   1. OPERATION. `bodyFormEligible` hardcoded `classifyOperation(active, "prune")`, so the
 *      population was always prune-shaped, while the footer's claim interpolates the ENABLED
 *      operation names. In a distill-only configuration an errored or question output — which
 *      `prune` supports via input-scrub and `extract-distill` rejects outright — entered a
 *      population then described as "eligible for extract-distill".
 *   2. LIVENESS. `asyncRegionListMap` is a MINT-ONCE cache whose producer skips already-minted
 *      refs; every key was counted with no recheck, so a region since pruned, withheld or removed
 *      still counted as eligible.
 *   3. DOMAIN. Region queue coverage asked `stagedPrimaryTargets.has(ref)` — a region DISPLAY ref
 *      against a CALLID-only set — so a genuinely queued region always counted as unqueued.
 *
 * All three push the counts toward "some eligible, not all queued", which renders NO footer. That
 * is why the audit's real-injection contrast saw no footer in either arm: the failure mode is
 * silence, and silence is indistinguishable from the ordinary case unless the population is driven.
 *
 * A FOURTH, SEPARATE FIX — the eviction check was UNCONDITIONAL. Losing a `toolParameters` entry
 * loses the tool NAME, which only the protected-name and protected-path relations need. An
 * occurrence already excluded on name-independent grounds is decidably a non-member without it and
 * cannot change any count, so it must not make the whole population `unknown`.
 *
 * REACHABILITY, CHECKED RATHER THAN ASSUMED. That eviction branch is reachable only because the
 * real transform supplies `requestActiveTable`, which `state/tool-cache.ts:33` builds over the
 * MESSAGE ARRAY's tool occurrences — so an evicted callID whose part is still present does have an
 * active representation. `inject.ts:1331`'s fallback builds over `toolParameters.keys()` instead,
 * where an evicted callID has no entry and the branch cannot fire. The eviction tests below pass
 * `requestActiveTable` for exactly that reason: driving the 4-argument fallback would have tested
 * a path on which the guard is dead, and reported a pass that established nothing.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import { createSessionState } from "../lib/state/state.js"
import { createTestSessionState as createRawSessionState } from "./ordinary-epoch-fixture.js"
import { insertManagementContext } from "../lib/messages/inject.js"
import {
    buildManagementActiveView,
    buildAsyncRegionContext,
} from "../lib/messages/target-classification.js"
import { classifyAsyncCallbacks } from "../lib/messages/async-task-return.js"
import { stepChronology } from "../lib/state/utils.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"
import { classifyOperation } from "../lib/messages/active-representation.js"

const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {} }
const SES = "ses_b3"

const PROMPT_FIELDS = {
    agent: "build",
    model: { providerID: "anthropic", modelID: "claude-opus-5" },
}

function makeUserMessage(id: string): any {
    return {
        info: { id, sessionID: SES, role: "user", time: { created: 1 }, ...PROMPT_FIELDS },
        parts: [{ type: "text", text: "user turn", id: id + "_p", messageID: id, sessionID: SES }],
    }
}

/** A completed ordinary output: BOTH operations support it. */
function makeCompletedTool(id: string, callID: string, tool = "bash"): any {
    return {
        info: { id, sessionID: SES, role: "assistant", time: { created: 1 } },
        parts: [
            {
                type: "tool",
                callID,
                tool,
                state: { status: "completed", input: { command: "echo ok" }, output: "out" },
            },
        ],
    }
}

/**
 * An ERRORED ordinary output. This is the discriminating form, established from
 * `classifyOperation` (`active-representation.ts:661-664`): `ordinary-error` is prune-supported
 * (`input-scrub`) and extract-distill-REJECTED (`error-form`). It is chosen over a `question`
 * output deliberately — `question` is a default-protected tool name, so a question fixture would
 * be excluded by the protection gate BEFORE form eligibility was ever consulted, and would pass
 * for a reason that has nothing to do with the operation set.
 */
function makeErroredTool(id: string, callID: string, tool = "bash"): any {
    return {
        info: { id, sessionID: SES, role: "assistant", time: { created: 1 } },
        parts: [
            {
                type: "tool",
                callID,
                tool,
                state: { status: "error", input: { command: "boom" }, error: "it failed" },
            },
        ],
    }
}

function collectInjectedText(messages: any[]): string {
    let out = ""
    for (const m of messages) {
        for (const p of m.parts || []) {
            if (typeof p.text === "string") out += "\n" + p.text
            if (p.state && typeof p.state.output === "string") out += "\n" + p.state.output
        }
    }
    return out
}

/** `prune`/`distill` here are the CONFIG permissions the capability resolver reads. */
function makeConfig(opts: { prune: boolean; distill: boolean }): any {
    return {
        contextAwareness: {
            enabled: true,
            mode: "optimize",
            thresholds: { advisory: 0, managementPhase: 90, critical: 94 },
            accumulationInterval: { cyclic: 0, optimize: 150_000 },
            assessmentStepLimit: 6,
            hardFloor: { enabled: true, retentionPct: 0.5 },
            promotion: { enabled: true },
            reset: { enabled: true, cyclicTriggerCount: 4 },
            sunsetSteps: 6,
            stepProtection: 4,
            modeAutoThreshold: 300_000,
            modelModes: {},
            agentModes: {},
            disabledAgents: [],
            statusInjection: "event-gated",
            positionHints: true,
        },
        tools: {
            settings: {
                protectedTools: ["task", "write", "edit", "multiedit", "apply_patch", "skill", "question"],
            },
            distill: { permission: opts.distill ? "allow" : "deny", showDistillation: false },
            compress: { permission: "deny", showCompression: false, protectedTools: ["task"] },
            prune: { permission: opts.prune ? "allow" : "deny" },
        },
        protectedFilePatterns: [],
        protectedUserMessages: true,
        commands: { enabled: true },
        hostPermissions: { agentToolPermissions: new Map() },
        debug: false,
    }
}

/** A session in an active management phase, with `occurrences` admitted to the tool cache. */
function fixture(occurrences: { id: string; callID: string; tool: string }[]): {
    state: any
    messages: any[]
} {
    const state: any = createSessionState()
    state.sessionId = SES
    // Enrollment resolves the per-agent policy from this identity; without it
    // `ensureEnrolledContextAwarenessPolicy` returns null and injection returns at inject.ts:1332
    // having emitted NOTHING — which every absence assertion below would satisfy vacuously.
    state.agentName = "test-agent"
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.usableCapacity = 1_000_000
    state.contextAwareness.lastTokenCount = 200_000
    state.contextAwareness.lastUsagePct = 20
    state.modelContextLimit = 1_000_000
    state.phaseReason = "optimization-checkpoint"
    state.managementListInitialized = true

    const messages: any[] = [makeUserMessage("u0")]
    for (const occ of occurrences) {
        state.toolParameters.set(occ.callID, {
            tool: occ.tool,
            parameters: { command: "x" },
            step: 0,
            tokenCount: 100,
        })
        state.messageRefs.byRawId.set(occ.id, occ.id.replace("a_", "msg"))
        state.messageRefs.byRef.set(occ.id.replace("a_", "msg"), occ.id)
        state.toolIdList.push(occ.callID)
    }
    return { state, messages }
}

/** Mirrors `tool-cache.ts:33` — the active view production actually supplies to injection. */
function requestTableOver(state: any, messages: any[], callIDs: string[]): any {
    return buildManagementActiveView(state, messages, callIDs)
}

const NONE_FOR = (ops: string) =>
    new RegExp(`No tool outputs or Task callback regions currently eligible for ${ops}\\.`)
const ALL_QUEUED_FOR = (ops: string) =>
    new RegExp(`All tool outputs and Task callback regions currently eligible for ${ops} are queued\\.`)
const UNAVAILABLE = /Eligibility of tool outputs and Task callback regions for .* unavailable:/

describe("CP-ctx-047 B3 — the population is qualified by the ENABLED operations", () => {
    it("FIXTURE GUARD: the errored form genuinely divides prune from extract-distill", () => {
        const { state, messages } = fixture([{ id: "a_err", callID: "toolu_err001", tool: "bash" }])
        messages.push(makeErroredTool("a_err", "toolu_err001"))
        const active = requestTableOver(state, messages, ["toolu_err001"])
        const entry = active.get("toolu_err001")

        // Without this the whole group could pass on a form both operations reject, or both
        // accept, and would establish nothing about operation qualification.
        assert.ok(entry, "the errored occurrence materialized an active representation")
        assert.notEqual(
            classifyOperation(entry, "prune").kind,
            "reject",
            "FIXTURE CANNOT EXPRESS THE DIFFERENCE: prune must ACCEPT this form",
        )
        assert.equal(
            classifyOperation(entry, "extract-distill").kind,
            "reject",
            "FIXTURE CANNOT EXPRESS THE DIFFERENCE: extract-distill must REJECT this form",
        )
    })

    it("distill-only: an errored output is NOT counted as extract-distill-eligible", () => {
        const { state, messages } = fixture([{ id: "a_err", callID: "toolu_err001", tool: "bash" }])
        messages.push(makeErroredTool("a_err", "toolu_err001"))
        state.manageableIdMap.set("msgerr-err001", "toolu_err001")

        insertManagementContext(
            state,
            makeConfig({ prune: false, distill: true }),
            noopLogger,
            messages,
            undefined,
            false,
            requestTableOver(state, messages, ["toolu_err001"]),
        )

        const injected = collectInjectedText(messages)
        // THE HEADLINE ASSERTION. Pre-fix the walk counted this output (prune accepts it), giving
        // total=1/queued=0 — "some eligible, not all queued" — which renders NO footer at all.
        assert.match(
            injected,
            NONE_FOR("extract-distill"),
            "the population must answer for extract-distill, the operation the claim names",
        )
    })

    it("NEGATIVE CONTROL: distill-only with a distillable output claims nothing", () => {
        const { state, messages } = fixture([{ id: "a_ok", callID: "toolu_ok0001", tool: "bash" }])
        messages.push(makeCompletedTool("a_ok", "toolu_ok0001"))
        state.manageableIdMap.set("msgok-ok0001", "toolu_ok0001")

        insertManagementContext(
            state,
            makeConfig({ prune: false, distill: true }),
            noopLogger,
            messages,
            undefined,
            false,
            requestTableOver(state, messages, ["toolu_ok0001"]),
        )

        const injected = collectInjectedText(messages)
        // A completed output IS extract-distill-eligible and is not queued, so neither claim is
        // true and no footer is correct. Without this control, a mutation making EVERYTHING
        // ineligible would satisfy the headline test above and look like a pass.
        assert.doesNotMatch(injected, NONE_FOR("extract-distill"), "a distillable target exists")
        assert.doesNotMatch(injected, ALL_QUEUED_FOR("extract-distill"), "and it is not queued")
    })

    it("prune-only: the SAME errored output is eligible, and reports as queued", () => {
        const { state, messages } = fixture([{ id: "a_err", callID: "toolu_err001", tool: "bash" }])
        messages.push(makeErroredTool("a_err", "toolu_err001"))
        state.manageableIdMap.set("msgerr-err001", "toolu_err001")
        state.stagedPrimaryTargets.add("toolu_err001")

        insertManagementContext(
            state,
            makeConfig({ prune: true, distill: false }),
            noopLogger,
            messages,
            undefined,
            false,
            requestTableOver(state, messages, ["toolu_err001"]),
        )

        const injected = collectInjectedText(messages)
        // The same fixture, the opposite operation set, the opposite membership verdict — which is
        // what proves the ops argument is actually consulted rather than incidentally agreeing.
        assert.match(injected, ALL_QUEUED_FOR("prune"), "prune accepts the errored form")
        assert.doesNotMatch(injected, NONE_FOR("prune"), "so the population is not empty")
    })
})

describe("CP-ctx-047 B3 — eviction makes the population unknown only when it could matter", () => {
    it("an evicted occurrence that no enabled operation accepts does NOT force unknown", () => {
        // One live, distillable, queued output, plus an ERRORED occurrence whose cache entry was
        // evicted. Under distill-only the errored form is rejected on name-independent grounds, so
        // its missing tool name cannot change any count.
        const { state, messages } = fixture([{ id: "a_ok", callID: "toolu_ok0001", tool: "bash" }])
        messages.push(makeCompletedTool("a_ok", "toolu_ok0001"))
        messages.push(makeErroredTool("a_gone", "toolu_gone01"))
        state.toolIdList.push("toolu_gone01")
        state.manageableIdMap.set("msgok-ok0001", "toolu_ok0001")
        state.manageableIdMap.set("msggone-gone01", "toolu_gone01")
        state.stagedPrimaryTargets.add("toolu_ok0001")
        assert.equal(state.toolParameters.has("toolu_gone01"), false, "FIXTURE GUARD: evicted")

        insertManagementContext(
            state,
            makeConfig({ prune: false, distill: true }),
            noopLogger,
            messages,
            undefined,
            false,
            requestTableOver(state, messages, ["toolu_ok0001", "toolu_gone01"]),
        )

        const injected = collectInjectedText(messages)
        assert.doesNotMatch(injected, UNAVAILABLE, "a decidable non-member must not blind the walk")
        // Assert the claim that SHOULD be present, not merely the absence of the unknown line —
        // otherwise a mutation suppressing the footer entirely would read as a pass.
        assert.match(injected, ALL_QUEUED_FOR("extract-distill"), "the real claim still renders")
    })

    it("an evicted occurrence that COULD be a member still forces unknown", () => {
        // Same shape, but the evicted occurrence is a COMPLETED output, which extract-distill
        // accepts. Its tool name is exactly what the protected-name and protected-path relations
        // need, so membership is genuinely undecidable and both claims must be withheld.
        const { state, messages } = fixture([{ id: "a_ok", callID: "toolu_ok0001", tool: "bash" }])
        messages.push(makeCompletedTool("a_ok", "toolu_ok0001"))
        messages.push(makeCompletedTool("a_gone", "toolu_gone01"))
        state.toolIdList.push("toolu_gone01")
        state.manageableIdMap.set("msgok-ok0001", "toolu_ok0001")
        state.manageableIdMap.set("msggone-gone01", "toolu_gone01")
        state.stagedPrimaryTargets.add("toolu_ok0001")
        assert.equal(state.toolParameters.has("toolu_gone01"), false, "FIXTURE GUARD: evicted")

        insertManagementContext(
            state,
            makeConfig({ prune: false, distill: true }),
            noopLogger,
            messages,
            undefined,
            false,
            requestTableOver(state, messages, ["toolu_ok0001", "toolu_gone01"]),
        )

        const injected = collectInjectedText(messages)
        // This is the conjugate of the test above, and it is what keeps the conditional fix from
        // degenerating into "deleted the eviction check".
        assert.match(injected, UNAVAILABLE, "an undecidable member must withhold both claims")
        assert.doesNotMatch(injected, ALL_QUEUED_FOR("extract-distill"), "no claim may slip through")
    })
})

/**
 * THE REGION HALF. Both region defects survived every mutation against the tool-output tests above
 * AND against the whole 3,749-test suite — a measured type-1 zero, not an assumption. The scene
 * below is the one from `cp047-region-gate-disposition.test.ts`: real captured host envelopes
 * driven through `classifyAsyncCallbacks`, so the region is minted by the producer rather than
 * planted in the map by hand.
 */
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
const regionLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return regionLogger
    },
}
let rseq = 0
const rPartId = () => `prt_starvpop${String(++rseq).padStart(19, "0")}`

function regionConfig(): any {
    const config: any = deepCloneConfig(defaultConfig)
    config.contextAwareness.mode = "optimize"
    config.contextAwareness.stepProtection = 0
    config.compactionAuto = false
    // A RAW region is admitted only when its tool is not body-protected or a grant exists
    // (`regionListEligible`). Dropping `task` keeps the fixture free of a promotion step that is
    // irrelevant to the population walk under test.
    config.tools.settings.protectedTools = []
    return config
}

function regionScene() {
    const messages: any[] = [
        {
            info: {
                id: `msg_user${String(++rseq).padStart(21, "0")}`,
                role: "user",
                sessionID: PARENT,
                agent: "build",
                model: { providerID: "anthropic", modelID: "claude-opus-5" },
                time: { created: 1_756_000_000_000 },
            },
            parts: [{ id: rPartId(), type: "text", text: "THE ACTUAL INSTRUCTION" }],
        },
        {
            info: {
                id: `msg_assistant${String(++rseq).padStart(17, "0")}`,
                role: "assistant",
                sessionID: PARENT,
                time: { created: 1_756_000_050_000 },
            },
            parts: [
                { id: rPartId(), type: "step-start" },
                {
                    id: rPartId(),
                    type: "tool",
                    tool: "task",
                    callID: `toolu_start${++rseq}`,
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
        },
        {
            info: {
                id: `msg_callback${String(++rseq).padStart(18, "0")}`,
                role: "user",
                sessionID: PARENT,
                agent: "build",
                model: { providerID: "anthropic", modelID: "claude-opus-5" },
                time: { created: 1_756_000_100_000 },
            },
            parts: [
                { id: rPartId(), type: "text", synthetic: true, text: bytes("completed.evidence_line") },
            ],
        },
        {
            info: {
                id: `msg_tail${String(++rseq).padStart(21, "0")}`,
                role: "assistant",
                sessionID: PARENT,
                time: { created: 1_756_000_150_000 },
            },
            parts: [
                { id: rPartId(), type: "step-start" },
                { id: rPartId(), type: "text", text: "TAIL REPLY" },
            ],
        },
    ]
    const state: any = createRawSessionState()
    // MUST equal the messages' own sessionID, or every region ref resolves `missing-target` and
    // reads exactly like a product defect.
    state.sessionId = PARENT
    state.agentName = "test-agent"
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.managementPhaseShown = true
    state.phaseReason = "assessment"
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    state.contextAwareness.lastTokenCount = 950_000
    state.contextAwareness.lastUsagePct = 95
    state.managementEntryTokenCount = 950_000
    state.resolvedMode = "optimize"
    messages.forEach((m, i) => {
        const ref = `msg${String(i).padStart(4, "0")}`
        state.messageRefs.byRef.set(ref, m.info.id)
        state.messageRefs.byRawId.set(m.info.id, ref)
    })
    state.currentStep = stepChronology(state, messages, new Set<string>()).total
    return { messages, state, regionRef: "msg0002-task_result" }
}

const regionInputFor = (state: any, messages: any[]): any => ({
    context: buildAsyncRegionContext(state, messages, classifyAsyncCallbacks(messages)),
    deliverySteps: stepChronology(state, messages, new Set<string>()).stepAtMessage,
})

function injectRegion(state: any, config: any, messages: any[]): string {
    const copy = [...messages]
    insertManagementContext(state, config, regionLogger, copy, regionInputFor(state, messages))
    return collectInjectedText(copy)
}

describe("CP-ctx-047 B3 — regions are counted live, and queued in the QUEUE'S OWN domain", () => {
    it("a genuinely staged region counts as QUEUED, not as an unqueued straggler", () => {
        const { messages, state, regionRef } = regionScene()
        const config = regionConfig()

        injectRegion(state, config, messages) // mint the ref through the real producer
        assert.ok(
            state.asyncRegionListMap.has(regionRef),
            `FIXTURE GUARD: the region must be minted, got [${[...state.asyncRegionListMap.keys()].join(", ")}]`,
        )
        const entry = state.asyncRegionListMap.get(regionRef)

        // Before staging, the region is eligible and unqueued: the ordinary case, no footer. This
        // is the control that makes the post-staging assertion attributable to STAGING.
        assert.doesNotMatch(
            injectRegion(state, config, messages),
            ALL_QUEUED_FOR("extract-distill or prune"),
            "FIXTURE GUARD: nothing is queued yet",
        )

        // The op's `regionKey` is producer-derived, which is the part this test turns on: the
        // defect asked `stagedPrimaryTargets.has(ref)` — a region DISPLAY ref against a CALLID-only
        // set — so a queued region always read as unqueued and the all-queued claim was
        // unreachable for regions.
        state.stagedOps.push({ tool: "prune", regions: [{ regionKey: entry.regionKey }] })

        assert.match(
            injectRegion(state, config, messages),
            ALL_QUEUED_FOR("extract-distill or prune"),
            "a staged region must be counted through stagedRegionToolFor",
        )
    })

    it("a minted region that has left the transcript is NOT still counted as eligible", () => {
        const { messages, state, regionRef } = regionScene()
        const config = regionConfig()

        injectRegion(state, config, messages)
        assert.ok(state.asyncRegionListMap.has(regionRef), "FIXTURE GUARD: minted")

        // The callback message goes away, as a prune, a withhold or a compression would take it.
        const without = messages.filter((m: any) => !m.info.id.startsWith("msg_callback"))
        assert.equal(without.length, messages.length - 1, "FIXTURE GUARD: one message removed")

        const injected = injectRegion(state, config, without)

        // THE STALENESS CONDITION ITSELF. `asyncRegionListMap` is mint-once and is never cleared
        // on this path, so the ref is still cached — if the map had simply been emptied, this test
        // would pass for a reason that has nothing to do with the liveness gate.
        assert.ok(
            state.asyncRegionListMap.has(regionRef),
            "FIXTURE GUARD: the stale ref is still cached, which is what makes the walk's recheck load-bearing",
        )
        assert.match(
            injected,
            NONE_FOR("extract-distill or prune"),
            "a region that is no longer live must leave the population",
        )
    })
})

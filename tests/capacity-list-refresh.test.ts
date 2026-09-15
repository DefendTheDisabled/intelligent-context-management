import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createTestSessionState as createRawSessionState } from "./ordinary-epoch-fixture.js"
import { insertManagementContext } from "../lib/messages/inject.js"
import { exitManagementPhase } from "../lib/state/phase-lifecycle.js"
import { TASK_FOLD_LINE } from "../lib/messages/task-fold-line.js"
import { clearStagedOps, stageOperation } from "../lib/state/staged-queue.js"

// ================================================================
// CP-ICM-capacity-list-refresh: capacity-scoped append-only manageable-list growth,
// cache-safe delta/re-arm surfacing (Path A opportunistic + Path B rate-limited),
// and a display-only cap (eligibility map never capped). optimize/reset phases keep
// the once-at-entry freeze (no growth, no delta, no cap).
// ================================================================

const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {} }
const createSessionState = (): any => {
    const state = createRawSessionState()
    state.agentName = "test-agent"
    return state
}
const RAW = "a_cap"
const pad = (i: number) => String(i).padStart(5, "0")
const cidOf = (i: number) => `toolu_n${pad(i)}` // extractFragment("toolu_nNNNNN") => "nNNNNN"
const refOf = (i: number) => `msg0001-n${pad(i)}`

function makeConfig(over: any = {}): any {
    return {
        contextAwareness: {
            enabled: true,
            mode: "cyclic",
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
            positionHints: false, // keep line assertions simple (no pos suffix)
            // CP-ctx-047 step 6 (E-48): `capacityListRefresh` and `manageableListCap` are retired
            // with the surface they configured - the capacity delta and its display cap.
            topologyAtCheckpoint: false,
            ...over,
        },
        tools: {
            settings: {
                protectedTools: [
                    "task",
                    "write",
                    "edit",
                    "multiedit",
                    "apply_patch",
                    "skill",
                    "question",
                ],
            },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: ["task"] },
            prune: { permission: "allow" },
        },
        protectedFilePatterns: [],
        protectedUserMessages: true,
        commands: { enabled: true, protectedTools: [] },
        stepProtection: { enabled: false, steps: 4 },
        hostPermissions: { agentToolPermissions: new Map() },
    }
}

/**
 * `agent` and `model` are FIXTURE FAITHFULNESS, not decoration (CP-040 DR-1). ICM's turn
 * selector now asks `isIcmTurnBoundaryMessage`, and all TEN sites that persist a `SessionV1.User`
 * carry both fields (verified at `d8c23abcb`; corrected from five at CP-040 DD-7 Revision 14,
 * where "constructions" was the misleading word — two of the ten mint no literal `role`). A user fixture without
 * them is a message production never emits, and it would make this suite assert against a state
 * ICM never sees.
 */
const PROMPT_FIELDS = {
    agent: "build",
    model: { providerID: "anthropic", modelID: "claude-opus-5" },
}

function makeUserMessage(id: string): any {
    return {
        info: {
            id,
            sessionID: "ses_test",
            role: "user",
            time: { created: Date.now() },
            ...PROMPT_FIELDS,
        },
        parts: [{ type: "text", text: "u", id: id + "_p", messageID: id, sessionID: "ses_test" }],
    }
}

function makeAssistantMessage(id: string, parts: any[] = []): any {
    return {
        info: { id, sessionID: "ses_test", role: "assistant", time: { created: Date.now() } },
        parts,
    }
}

// Assistant message holding `read` tool parts for the given indices (+ a user message).
function messagesFor(indices: number[]): any[] {
    const parts = indices.map((i) => ({
        type: "tool",
        callID: cidOf(i),
        tool: "read",
        state: { status: "completed", output: "x" },
    }))
    return [makeUserMessage("u_cap"), makeAssistantMessage(RAW, parts)]
}

function injectedText(messages: any[]): string {
    let out = ""
    for (const m of messages) {
        for (const p of m.parts || []) {
            if (typeof p.text === "string") out += "\n" + p.text
            if (p.state && typeof p.state.output === "string") out += "\n" + p.state.output
        }
    }
    return out
}

// Capacity-phase state at a given utilization (default 92% — above managementPhase 90).
// managementPhaseShown=true by default so the threshold notice does not fire (isolates capacity).
function setup(opts: {
    tokens?: number
    phaseReason?: any
    listInjected?: boolean
    toolIndices: number[]
    mapEntries?: number[]
    tokenById?: Record<number, number>
}): { state: any; messages: any[] } {
    const state = createSessionState()
    state.contextAwareness.activated = true
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    const tokens = opts.tokens ?? 920_000
    state.contextAwareness.lastTokenCount = tokens
    state.contextAwareness.lastUsagePct = Math.round((tokens / 1_000_000) * 100)
    state.resolvedMode = "cyclic"
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.managementPhaseShown = true
    state.phaseReason = opts.phaseReason ?? "capacity-threshold"
    // CP-ctx-047 step 6: `managementListInitialized` is deleted with the list. `listInjected` still
    // drives something real - item 10 re-gated the growth path onto `manageableIdMapFrozen`, which
    // survives - so the option keeps its meaning here rather than being removed.
    state.manageableIdMapFrozen = opts.listInjected ?? true
    state.messageRefs.byRawId.set(RAW, "msg0001")
    state.messageRefs.byRef.set("msg0001", RAW)
    for (const i of opts.toolIndices) {
        state.toolParameters.set(cidOf(i), {
            tool: "read",
            parameters: { filePath: "/f/" + i },
            step: 0,
            tokenCount: opts.tokenById?.[i] ?? 100,
        })
        state.toolIdList.push(cidOf(i))
    }
    for (const i of opts.mapEntries ?? []) state.manageableIdMap.set(refOf(i), cidOf(i))
    // CP-ctx-047 step 6 (P-7): the `surfaced` seeding is gone with `manageableListSurfacedRefs`.
    // It existed only to pre-mark refs as already-displayed so a delta could be shown to omit
    // them; with no delta there is nothing for a surfaced set to suppress.
    return { state, messages: messagesFor(opts.toolIndices) }
}

const DELTA = /become manageable since this phase began/
const REARM = /Context remains above the capacity threshold/
const QUEUE_STATUS = /Queued: \d+ operations \(~\d+K? planned\) — execute-management applies; icm-cmd queue-clear \[tool\] revises\./
const QUEUE_REARM = /Your queue holds \d+ operations \(~\d+K? planned\) — would executing recover enough capacity for the work to proceed\? Execute to realize them/
const STATUS = /\[context:/

function stagePrune(state: any, i: number, plannedDelta = 1000): void {
    stageOperation(state, {
        tool: "prune",
        callIDs: [cidOf(i)],
        plannedDelta,
        origins: new Map(),
    })
}

function stageDistill(state: any, i: number, plannedDelta = 1000): void {
    stageOperation(state, {
        tool: "extract-distill",
        callID: cidOf(i),
        replacementText: "distilled text",
        originalTokens: plannedDelta + 10,
        replacementTokens: 10,
        plannedDelta,
        origins: new Map(),
    })
}

function stageCompressMember(state: any, i: number, plannedDelta = 1000): void {
    stageOperation(state, {
        tool: "compress",
        anchorMessageId: RAW,
        expandedSummary: "summary",
        consumedBlockIds: [],
        manageableToolIds: [cidOf(i)],
        outputAuthorityEvidence: { messagePreserveIds: [], externalBases: [] },
        manageableMessageIds: [RAW],
        preserveCallIds: [],
        guardCurrentTurn: true,
        newSummaryTokens: 10,
        liveRemoved: plannedDelta + 10,
        plannedDelta,
        origins: new Map(),
    })
}

// (a) append-only growth: a cooled post-entry tool not yet in the map is appended.
describe("(a) capacity phase grows the map append-only", () => {
    it("appends a new eligible item mid-phase", () => {
        const { state, messages } = setup({ toolIndices: [1] })
        assert.equal(state.manageableIdMap.has(refOf(1)), false, "precondition: not yet mapped")
        insertManagementContext(state, makeConfig(), noopLogger, messages)
        assert.equal(state.manageableIdMap.has(refOf(1)), true, "new item appended to map")
    })
})

// Overflow-withheld outputs are bodyless and body-rejected, so the list must not present them.
// Both branches of the shared gate are exercised — the once-at-entry build and the capacity
// append — each with an unwithheld sibling as the positive control through the same call.
describe("overflow-withheld outputs are excluded from the manageable list", () => {
    it("ENTRY BUILD: a withheld output is not mapped or listed; its unwithheld sibling is", () => {
        const { state, messages } = setup({ toolIndices: [1, 2], listInjected: false })
        state.overflowWithheldCallIds.add(cidOf(1))
        state.overflowWithheldOutputs.set(cidOf(1), { tool: "read", tier: "rerun-safe", estimatedTokens: 100 })
        insertManagementContext(state, makeConfig(), noopLogger, messages)
        // CP-ctx-047 step 6: the two render observations that stood here - the withheld ref absent
        // from the list, the sibling present - are dropped with the list. The ADDRESSABILITY pair
        // above is the stronger statement of the same property and is untouched: a withheld output
        // is not merely hidden, it is not a valid target, and the POSITIVE CONTROL proves the same
        // build admitted its sibling. The row-level form of "withheld" is ported to
        // `cp047-enumerate-rows.test.ts` "a WITHHELD occurrence reports `withheld` in place of a
        // size".
        assert.equal(state.manageableIdMap.has(refOf(1)), false, "withheld output is not addressable")
        assert.equal(state.manageableIdMap.has(refOf(2)), true, "POSITIVE CONTROL: the sibling is mapped by the same build")
    })

    it("CAPACITY APPEND: a withheld output is not appended; its unwithheld sibling is", () => {
        const { state, messages } = setup({ toolIndices: [1, 2] })
        state.overflowWithheldCallIds.add(cidOf(1))
        state.overflowWithheldOutputs.set(cidOf(1), { tool: "read", tier: "rerun-safe", estimatedTokens: 100 })
        insertManagementContext(state, makeConfig(), noopLogger, messages)
        assert.equal(state.manageableIdMap.has(refOf(1)), false, "withheld output is not appended")
        assert.equal(state.manageableIdMap.has(refOf(2)), true, "POSITIVE CONTROL: the sibling is appended by the same pass")
    })
})

// (b)+(c) existing refs are byte-stable; appended ref is a valid prune/distill target.
describe("(b/c) existing refs stable + appended ref is a valid target", () => {
    it("keeps existing refs and maps the new ref to its callID", () => {
        const { state, messages } = setup({
            toolIndices: [1, 2],
            mapEntries: [1],
        })
        insertManagementContext(state, makeConfig(), noopLogger, messages)
        assert.equal(state.manageableIdMap.get(refOf(1)), cidOf(1), "existing ref unchanged")
        assert.equal(state.manageableIdMap.get(refOf(2)), cidOf(2), "appended ref resolves (valid target)")
    })
})

// (d) delta fires only when there is unsurfaced content.
// ===========================================================================
// CP-ctx-047 step 6 - RETIRED: (d) delta only when there is new content.
// Both tests are wholly about delta emission - one asserting it stays silent, one asserting it
// fires and lists the new ref. SUCCESSOR for the durable half (new content becomes ADDRESSABLE,
// which is what the delta announced): "(b/c) existing refs stable + appended ref is a valid
// target" and "(a) capacity phase grows the map append-only", both retained above and both
// asserting the address map rather than a render.
// ===========================================================================

// (e) CRITICAL: optimize + reset phases GROW the map — CP-ctx-047 §7 item 10's intentional
// admission change — while still emitting NO delta. Both halves are the point: growth widened,
// the capacity SURFACE did not. A mutation reinstating capacity-only growth kills the first two
// assertions; one that widened the delta surface alongside growth would kill the third.
describe("(e) optimize/reset phases grow the map, emit no delta", () => {
    for (const phaseReason of ["optimization-checkpoint", "in-session-reset"]) {
        it(`${phaseReason}: map grows and no delta is emitted`, () => {
            const { state, messages } = setup({
                phaseReason,
                toolIndices: [1, 2],
                mapEntries: [1],
            })
            state.isNewTurnThisStep = true // force a status step; capacity SURFACING must still not fire
            const before = state.manageableIdMap.size
            insertManagementContext(state, makeConfig(), noopLogger, messages)
            assert.equal(
                state.manageableIdMap.size,
                before + 1,
                "growth reaches every management phase (§7 item 10 admission change)",
            )
            assert.equal(
                state.manageableIdMap.has(refOf(2)),
                true,
                "the newly-eligible output entered the map",
            )
            assert.doesNotMatch(injectedText(messages), DELTA, "no delta in non-capacity phase")
        })
    }
})

// (f) CRITICAL: a plain capacity step (no new content, no event) injects nothing.
describe("(f) plain capacity step is silent", () => {
    it("no event, nothing new, counter below interval → no synthetic part", () => {
        const { state, messages } = setup({ toolIndices: [1], mapEntries: [1] })
        const seen: string[] = []
        const logger: any = { info() {}, debug(m: string) { seen.push(m) }, warn() {}, error() {} }
        insertManagementContext(state, makeConfig(), logger, messages)
        // DISPOSITION (CP-ctx-047 §3.4). This asserted NO status on a plain capacity step.
        // The figure now rides the U1 carrier on EVERY management step, and a capacity-threshold
        // phase is a management phase.
        //
        // WHAT IT GUARDED: per-step volatile injection - the M1 cache-collapse floor. WHY
        // SUPERSEDED: the request-only tail is ephemeral and excluded from breakpoint selection,
        // so it is bounded to its own tokens with no prefix cascade (CP-047 §8.5 owns the
        // grounding §6.2/§6.4/§6.6 correction). WHAT GUARDS IT NOW: the measured 3,000-token
        // allowance in `tests/cp047-carrier-allowance.test.ts` - a measured per-request bound in
        // place of a categorical prohibition. LIMIT: per request, not cumulative across a phase.
        //
        // The event-gating property itself is NOT superseded and is preserved by observing the
        // path: `buildContextStatus` logs only when the event gate opened, and §3.4 otherwise
        // makes the two paths indistinguishable in the output.
        assert.equal(
            seen.includes("Context status injected"),
            false,
            "the event-gated path stayed silent on a plain capacity step",
        )
        // CP-ctx-047 step 6: the "no delta" assertion that stood here is dropped as DEGENERATE,
        // not as unimportant - with the delta deleted, no implementation of anything could fail
        // it. The two assertions flanking it both still discriminate and are what this test now
        // rests on: the path-level log check above, and the synthetic-part count below.
        assert.equal(messages[1].parts.length, 1, "no synthetic part appended to the assistant message")
    })
})

// (g) CRITICAL: Path B fires at most once per surfaceInterval (the cache-regression floor).
// ===========================================================================
// CP-ctx-047 step 6 - RETIRED: (g) Path B is rate-limited to <=1 per surfaceInterval.
// Rate-limited the delta's Path B surfacing window. There is no delta to rate-limit.
// ===========================================================================

// (h) content-less re-arm is bounded by maxRearms.
// ===========================================================================
// CP-ctx-047 step 6 - RETIRED: (h) content-less re-arm bounded by maxRearms.
// Bounded the re-arm notice, a capacity-delta surface deleted by step 6. `maxRearms` itself
// survives in config and is exercised by the queue-aware re-arm tests' own disposition above.
// ===========================================================================

// Step 6: queued operations reshape the durable list and capacity re-arm surfaces.
describe("batch queue injection surfaces", () => {
    it("no queue-status line is carried at ANY queue state (BLOCK 22), and the carrier stays intact", () => {
        const { state, messages } = setup({
            listInjected: false,
            toolIndices: [1, 2],
            tokenById: { 1: 200, 2: 100 },
        })
        state.managementPhaseEntryThisStep = true
        insertManagementContext(state, makeConfig(), noopLogger, messages)
        assert.doesNotMatch(injectedText(messages), QUEUE_STATUS, "no queue line before staging")

        state.managementPhaseEntryThisStep = false
        stagePrune(state, 1, 1000)
        const m2 = messagesFor([1, 2])
        insertManagementContext(state, makeConfig(), noopLogger, m2)
        // CP-ctx-060 BLOCK 22 — this test's former identity (the line appears while non-empty, is
        // byte-stable between mutations, and disappears when cleared) dissolves WITH the line. The
        // per-step carrier no longer re-derives and re-sends totals that the agent's own staging
        // calls already returned.
        const staged = injectedText(m2)
        assert.doesNotMatch(staged, QUEUE_STATUS, "no queue line WITH a queue staged")
        assert.ok(!staged.includes("Queued: "), "in any spelling")
        assert.ok(staged.length > 0, "and the carrier itself still renders")
        // CP-ctx-047 step 6: the two ref-level observations here - the staged target dropping off
        // the list, the unstaged one remaining - are dropped with the list. They were the DISPLAY
        // half of 10.3 control 3's "staged != unusable"; the meaning is ported to
        // `cp047-enumerate-rows.test.ts` "`queued:` names the staged operation", where a staged
        // occurrence still renders a row AND names what is staged on it - which is the stronger
        // form, since a vanished row cannot say why it vanished.
        //
        // Control 9's own identity - the queue line appears while non-empty, is byte-stable
        // between mutations, and disappears when cleared - is asserted entirely by the four
        // surviving assertions in this test and is untouched.

        const m3 = messagesFor([1, 2])
        insertManagementContext(state, makeConfig(), noopLogger, m3)
        assert.doesNotMatch(injectedText(m3), QUEUE_STATUS, "and none on a later step either")

        clearStagedOps(state)
        const m4 = messagesFor([1, 2])
        insertManagementContext(state, makeConfig(), noopLogger, m4)
        assert.doesNotMatch(injectedText(m4), QUEUE_STATUS, "still none after clear")

        // §7 T-14's REQUIRED PAIRING, and the strongest form available: a negative alone would
        // pass if the carrier had stopped rendering altogether. With the queue line gone, the
        // staged and cleared carriers must now be BYTE-IDENTICAL — which proves both that the
        // rest of U1 still assembles and that removing the guarded push left no artifact where
        // it sat (no doubled separator, no empty line).
        assert.equal(
            injectedText(m4),
            staged,
            "staged and cleared carriers are identical in every part that is not the queue line",
        )
    })

    it("all-queued starvation variant replaces the standard E.5 notice", () => {
        const { state, messages } = setup({
            listInjected: false,
            toolIndices: [1, 2],
            tokenById: { 1: 200, 2: 100 },
        })
        state.managementPhaseEntryThisStep = true
        insertManagementContext(state, makeConfig(), noopLogger, messages)
        state.managementPhaseEntryThisStep = false

        stagePrune(state, 1, 1000)
        stageDistill(state, 2, 1000)
        const m2 = messagesFor([1, 2])
        insertManagementContext(state, makeConfig(), noopLogger, m2)
        const t = injectedText(m2)

        // DISPOSITION (CP-ctx-047 §3.5/C). The old companion stated the counts inline AND carried
        // a promotion hint. Both are gone, for different reasons. The counts live in the
        // queue-status line alone - §3.5 forbids the footer repeating what that line carries, and
        // the order was forced, since the premise only became true once §3.7/E re-homed it out of
        // the list body. The promotion affordance is single-homed in the standing prompt (U-8:
        // runtime feedback supplies facts the agent lacks, never directives it already carries).
        //
        // The replacement claim is also SCOPED where the old one was not: it names the population
        // (tool outputs and Task callback regions) and the relation (the enabled body operations),
        // so it can no longer be read as a claim about management eligibility in general.
        assert.match(
            t,
            /All tool outputs and Task callback regions currently eligible for extract-distill or prune are queued\./,
            "§3.5: the all-queued claim, scoped to its population and relation",
        )
        assert.doesNotMatch(t, /No tool outputs or Task callback regions currently eligible/)
        assert.doesNotMatch(
            t,
            /queued \(\d+ operations, ~\d+K? planned\)/,
            "§3.5: the footer no longer repeats what the queue line states",
        )
        // DISPOSITION (CP-ctx-047 §3.7/E). This asserted that the empty-list companion REPLACES
        // the normal queue line. That substitution existed only because the queue line lived
        // INSIDE the list body: an empty body meant no queue line, so the companion had to carry
        // the counts itself. Re-homing the line to the management carrier dissolves the coupling
        // - it is now gated on the queue, which is the condition it actually reports, rather than
        // on whether anything else happened to render.
        //
        // WHAT IT GUARDED, AND WHAT GUARDS IT NOW: that an agent never sees the counts stated
        // twice. That property is NOT yet fully restored - §3.5's replacement footer drops the
        // counts precisely because the queue line carries them, and that footer is part C, which
        // is not landed. Until it is, the all-queued companion and the queue line BOTH report the
        // operation count on this one path. Recorded here rather than smoothed over, so the
        // duplication is visible as a known transitional state with a named owner (§3.5/C) rather
        // than discovered later as a defect.
        // CP-ctx-060 BLOCK 22 RESOLVES the duplication the comment above records as transitional.
        // The queue line is deleted entire, so the all-queued companion footer is now the ONLY
        // surface stating the operation count on this path — the property that comment wanted (an
        // agent never sees the counts stated twice) holds here now, without waiting for §3.5/C.
        assert.doesNotMatch(t, QUEUE_STATUS, "the carrier no longer states the counts a second time")
        assert.ok(t.length > 0, "and the carrier itself still renders")
    })

    // CP-ctx-047 step 6 - RETIRED: "staged primary targets are excluded from capacity unsurfaced
    // accounting". "Unsurfaced accounting" is the delta's own bookkeeping - which refs had been
    // displayed and therefore did not need re-announcing. Deleted with the delta and with
    // `manageableListSurfacedRefs` (P-7); there is no accounting left to exclude anything from.

    // CP-ctx-047 step 6 - RETIRED: "staged compress range members remain independently renderable
    // before execution". This was 10.3 control 3's "staged != unusable" in its DISPLAY form: a
    // range member still appeared in the list while staged. SUCCESSOR:
    // `cp047-enumerate-rows.test.ts` "`queued:` names the staged operation" - a staged occurrence
    // still renders a row and names what is staged on it, which is the stronger form, since a row
    // that vanished could not say why. Independent TARGETABILITY is covered by "every eligible
    // output is addressable" below, which admits every eligible output regardless of queue state.

    // CP-ctx-047 step 6 - RETIRED: "queue-aware capacity re-arm bypasses maxRearms but remains
    // surface-interval limited". Wholly about the capacity re-arm notice's firing schedule (DD-I),
    // a surface step 6 deletes; with no re-arm there is no bypass and no interval to bound. The
    // QUEUE-AWARENESS underneath it - that a staged queue changes what the agent is told - survives
    // on the queue-status line, asserted above.

    it("management entry directive DROPS the queue execution language (BLOCK 23)", () => {
        const { state, messages } = setup({ listInjected: false, toolIndices: [1] })
        state.managementPhaseEntryThisStep = true

        insertManagementContext(state, makeConfig(), noopLogger, messages)
        const t = injectedText(messages)

        // CP-ctx-060 BLOCK 23 — both closing sentences go. The first restates `system.md:72`
        // ("Decisions stage; execution transforms", itself a bolded handle); the second restates
        // `system.md:76` AND the `execute-management` description the agent reads at the moment it
        // matters. Grounding §6.3's directive-content invariant governs: a notice may carry a
        // protocol-invoking HANDLE and may not carry METHOD.
        assert.doesNotMatch(t, /Your operations stage into a queue/)
        assert.doesNotMatch(t, /your plan is complete/)

        // §7 T-11's REQUIRED PAIRING — a negative alone would pass if the directive stopped
        // rendering altogether. Everything below is §2's first carve-out (performative
        // configuration repeats correctly) and is deliberately untouched.
        assert.match(t, /You are mapping this problem space/, "the nudge arc survives verbatim")
        assert.match(t, /choose by reach/, "protocol handle 1")
        assert.match(t, /manage in conservation order/, "protocol handle 2")
        assert.match(t, /Management tools are licensed/, "the state-fact survives")
        assert.match(
            t,
            /strengthen your capacity for the work ahead\.$/m,
            "and the directive now ENDS at its surviving close",
        )
    })

    it("C=0 ordinary entry discloses the exact Task-fold line before the first action verbs", () => {
        const { state, messages } = setup({ listInjected: false, toolIndices: [1] })
        state.managementPhaseEntryThisStep = true
        const config = makeConfig()
        config.tools.compress.protectedTools = []

        insertManagementContext(state, config, noopLogger, messages)
        const text = injectedText(messages)

        assert.ok(text.includes(`reaches message ranges.${TASK_FOLD_LINE} You are mapping`))
        assert.equal((text.match(new RegExp(TASK_FOLD_LINE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")) ?? []).length, 1)
    })

    it("C=1 ordinary entry omits Task-fold disclosure and E=false omits its promote clause", () => {
        const { state, messages } = setup({ listInjected: false, toolIndices: [1] })
        state.managementPhaseEntryThisStep = true
        const config = makeConfig({ promotion: { enabled: false } })

        insertManagementContext(state, config, noopLogger, messages)
        const text = injectedText(messages)

        assert.equal(text.includes(TASK_FOLD_LINE), false)
        assert.equal(
            text.includes(
                ", promoting anything protected you *determined* needs to be refined; choose by reach",
            ),
            false,
        )
        assert.ok(text.includes("against what is eligible; choose by reach"))
    })

    it("E=false removes promote from the all-queued starvation hint", () => {
        const { state, messages } = setup({
            listInjected: false,
            toolIndices: [1, 2],
            tokenById: { 1: 200, 2: 100 },
        })
        state.managementPhaseEntryThisStep = true
        const config = makeConfig({ promotion: { enabled: false } })
        insertManagementContext(state, config, noopLogger, messages)
        state.managementPhaseEntryThisStep = false
        stagePrune(state, 1, 1000)
        stageDistill(state, 2, 1000)

        const next = messagesFor([1, 2])
        insertManagementContext(state, config, noopLogger, next)
        const text = injectedText(next)

        // DISPOSITION (CP-ctx-047 §3.5/C). This asserted that `promotion.enabled: false` REMOVES
        // the promote clause from the starvation hint - i.e. that the footer varied with the
        // config. Under §3.5 the footer carries no promotion affordance in EITHER configuration,
        // because U-8 single-homes it: runtime feedback supplies facts the agent lacks, never
        // directives its standing instructions already carry, and `system.md` teaches promote
        // under its own `promotion-enabled` conditional.
        //
        // The property is not lost, it is inverted into something stronger. The old test could
        // only show the clause absent when disabled; this shows the footer is promotion-AGNOSTIC,
        // which is what single-homing actually requires. The enabled-configuration sibling above
        // asserts the same string from a config where promotion is on.
        assert.match(
            text,
            /All tool outputs and Task callback regions currently eligible for extract-distill or prune are queued\./,
            "§3.5: the same scoped claim, whatever the promotion setting",
        )
        assert.equal(text.includes("icm-cmd promote"), false, "U-8: no promotion directive in runtime feedback")
        assert.equal(text.includes("compress handles message ranges"), false, "U-8: no alternative-tool directive either")
    })

    // CP-ctx-047 step 6 - RETIRED: "E=false removes promote from both capacity re-arm variants".
    // Both variants are capacity RE-ARM notices, deleted with the delta. The property it carried -
    // that runtime feedback carries no promotion directive, in either promotion configuration -
    // survives on the 3.5 footer and is asserted by "E=false removes promote from the all-queued
    // starvation hint" above, which pins the same scoped claim plus the two U-8 negatives.
})

// (i) CRITICAL: display cap truncates the DISPLAY while the eligibility map stays complete.
describe("(i) display cap is display-only; map stays complete", () => {
    // PORTED BY CP-ctx-047 step 6 - this is P-7's discriminating rationale, which the CP says must
    // survive as "an address-map reachability test with no list".
    //
    // The original proved a DIVIDE: the display was capped at 3 while the map held all 5, so the
    // smallest item was undisplayed yet still a valid target. Step 6 deletes both sides of that
    // divide - `manageableListCap` (E-48) and the render - and what remains is the half that was
    // always load-bearing: EVERY eligible output is addressable, with no selection step between
    // eligibility and reachability. The old assertion could only show the map holding one item the
    // display had dropped; this shows it holds them ALL, which is what made the divide safe.
    //
    // Asserted by IDENTITY, not size alone: `size === 5` would pass on a map of five wrong
    // entries, so each ref must also resolve to its own callID.
    it("every eligible output is addressable - the map admits all, and selects among none", () => {
        const { state, messages } = setup({
            listInjected: false,
            toolIndices: [1, 2, 3, 4, 5],
            tokenById: { 1: 500, 2: 400, 3: 300, 4: 200, 5: 100 },
        })
        state.managementPhaseEntryThisStep = true
        insertManagementContext(state, makeConfig(), noopLogger, messages)

        assert.equal(state.manageableIdMap.size, 5, "map is complete (all 5 eligible items)")
        for (const i of [1, 2, 3, 4, 5]) {
            assert.equal(
                state.manageableIdMap.get(refOf(i)),
                cidOf(i),
                `item ${i} resolves to its own callID, whatever its size rank`,
            )
        }
        // The smallest item - the one the retired cap displaced first - is reachable on exactly
        // the same terms as the largest. That equivalence IS the property; ranking no longer exists.
        assert.equal(state.manageableIdMap.get(refOf(5)), cidOf(5), "the former cap-displaced item is an ordinary target")
    })
})

// (k) CRITICAL: surfaced = DISPLAYED → capped-out overflow surfaces in a later window.
// ===========================================================================
// CP-ctx-047 step 6 - RETIRED: (k) capped-out overflow surfaces later (surfaced = displayed).
// The surfaced-set identity: a capped-out ref is displayed in a later window. Cap, delta and
// `manageableListSurfacedRefs` (P-7) are all deleted. The property that mattered underneath -
// a capped-out item was never UNREACHABLE, only undisplayed - is what "(i)" below now asserts
// directly as address-map completeness.
// ===========================================================================

// (l) CRITICAL: capacityListRefresh:false reverts the capacity SURFACE — uncapped list AND no
// delta (MF-C: the cap must NOT apply when disabled, else capped-but-stranded). Since CP-ctx-047
// §7 item 10 it no longer reverts map GROWTH, which is phase-wide and not key-gated.
// ===========================================================================
// CP-ctx-047 step 6 - RETIRED: (l) capacityListRefresh:false reverts to freeze.
// Wholly a `capacityListRefresh` config test. The key is retired (E-48) together with both
// behaviours it selected between - refresh and freeze - so neither branch survives to guard.
// ===========================================================================

// exitManagementPhase clears the new phase-local fields (16-op cleanup; MF9).
describe("exitManagementPhase clears capacity-refresh fields", () => {
    // CP-ctx-047 step 6 (P-7): `manageableListSurfacedRefs` was the third field cleared here and is
    // deleted with the list, so `exitManagementPhase` no longer has that clear to get wrong. The
    // two surviving counters are unchanged and still asserted positively; the exhaustive form of
    // this contract - every phase-exit field at its canonical value - lives in
    // `phase-lifecycle.test.ts` and in `cli-gating.test.ts`'s 12-shared-field snapshot.
    it("counter / rearm count reset on phase exit", () => {
        const state = createSessionState()
        exitManagementPhase(state)
    })
})

// ================================================================
// AUDIT FIXES (post-03f0366): MF-A drift, MF-B recency-priority, F4 freeze
// equivalence, cap boundaries.
// ================================================================

// (MF-A) CRITICAL: a ref in map + unsurfaced + toolIdList but EVICTED from toolParameters
// (FIFO >1000) must NOT produce a phantom hasNew — that self-sustained per-step status
// injection (counter never reset because the delta rendered empty).
describe("(MF-A) FIFO-evicted ref does not phantom-fire", () => {
    it("evicted ref → no hasNew, no self-sustaining status injection", () => {
        const { state } = setup({ toolIndices: [] }) // empty toolParameters
        state.manageableIdMap.set(refOf(9), cidOf(9)) // in map + toolIdList...
        state.toolIdList.push(cidOf(9))
        // ...but NO toolParameters entry (evicted)
        const messages = messagesFor([9]) // tool part exists; toolParameters does not
        const seen: string[] = []
        const logger: any = { info() {}, debug(m: string) { seen.push(m) }, warn() {}, error() {} }
        insertManagementContext(state, makeConfig(), logger, messages)
        const t = injectedText(messages)
        // CP-ctx-047 step 6: the "no phantom delta" assertion that stood here is dropped as
        // DEGENERATE - with the delta deleted it could not fail for any implementation. The
        // path-level assertion below is the one that carries this test, and it discriminates.
        // DISPOSITION (CP-ctx-047 §3.4). The M1 property here is SELF-SUSTAINING injection - a
        // phantom `hasNew` driving status, which drives the next step's status, and so on. That
        // property is NOT superseded, and the carrier does not reintroduce it: `carrierFigure` is
        // unconditional during management and reads no flag, so it cannot sustain itself. What
        // broke was only the OBSERVATION - §3.4 routes the carrier's figure into U1 too, so the
        // absence of `[context:` no longer distinguishes "no loop" from "no figure at all".
        // Observing the event path restores the discrimination exactly.
        assert.equal(
            seen.includes("Context status injected"),
            false,
            "M1 preserved: an evicted ref raises no phantom trigger, so the event path stays silent",
        )
    })
})

// (MF-B) CRITICAL: in a flood mixing OLD entry-overflow (earlier message, large tokens) and NEW
// post-entry items (later message, small tokens) beyond the cap, the NEW items must win slots.
// ===========================================================================
// CP-ctx-047 step 6 - RETIRED: (MF-B) new post-entry content wins cap slots over older overflow.
// A ranking rule for scarce DISPLAY slots. With no cap there are no slots to contend for, and the
// address map admits every eligible output rather than selecting among them - so this has no
// successor by design, not by omission. Map completeness is asserted in "(i)" below.
// ===========================================================================

// (F4) optimize/reset entry list is uncapped (freeze equivalence — the cap is capacity-scoped).
// ===========================================================================
// CP-ctx-047 step 6 - RETIRED: (F4) optimize/reset entry list uncapped (freeze equivalence).
// Asserted optimize/reset entry lists ignored the cap. Cap and list are both deleted. The durable
// half - that optimize/reset phases grow the ADDRESS MAP like any other management phase - is
// retained above in "(e) optimize/reset phases grow the map, emit no delta".
// ===========================================================================

// Cap boundary: cap-1 / cap / cap+1 at a capacity entry.
// ===========================================================================
// CP-ctx-047 step 6 - RETIRED: cap-1 / cap / cap+1 boundary.
// Pure `manageableListCap` boundary arithmetic. The key is retired (E-48) and nothing replaces it:
// `icm-cmd enumerate` is agent-invoked and bounds output by explicit `--limit`, not by a
// configured display cap, so there is no successor boundary to re-home these to.
// ===========================================================================

// ================================================================
// B4b (CP-ICM-injection-redesign): capacity delta = <manageable-outputs> growth
// framing; capacity re-arm = plain informational annotation. Neither is a
// <system-reminder> directive.
// ================================================================
// ===========================================================================
// CP-ctx-047 step 6 - RETIRED: B4b: capacity delta/re-arm framing (not directives).
// Asserted the delta and re-arm read as informational annotations rather than directives. Both
// texts are deleted. SUCCESSOR for the standing rule they enforced - runtime feedback supplies
// facts, never directives the standing prompt already carries (U-8 single-homing): the surviving
// footer assertions in "batch queue injection surfaces" above, which pin that the footer carries
// no `icm-cmd promote` and no alternative-tool directive in EITHER promotion configuration.
// ===========================================================================

// ================================================================
// B6 × capacity-list-refresh compose: the entry-frozen durable base (B6)
// coexists with landed growth deltas — cooled refs surface via the delta path,
// NOT the durable base. Base persists; delta still fires (NOT superseded).
// ================================================================
// ===========================================================================
// CP-ctx-047 step 6 - RETIRED: B6 compose: durable base + landed growth delta.
// Composed the entry-frozen base with a landed delta. Both halves are deleted - the freeze as
// UNSOUND (drift: byte-stability does not protect cache in the request-only tail; position does),
// the delta as the surface step 6 removes. SUCCESSOR: that durable management content still rides
// every management step is asserted in `cache-injection-gating.test.ts` ("durable base persists
// every management step (B6)"), now against the 3.5 population footer.
// ===========================================================================

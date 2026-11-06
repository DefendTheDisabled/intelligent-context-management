import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { productionFixture, message, text, toolPart, cold } from "./cp054-production-fixture.js"
import { setContextCount } from "../lib/state/context-count.js"
import {
    buildPhaseIndicator,
    formatContextFigure,
    insertManagementContext,
} from "../lib/messages/inject.js"
import { handleContextStatus } from "../lib/commands/context-status.js"
import { handleInitManagement } from "../lib/commands/init-management.js"
import { buildQueuedProjectionLines } from "../lib/tools/queue-result.js"
import { enterCapacityPhaseOnFigure, updateContextUsage } from "../lib/hooks.js"
import { createSessionState } from "../lib/state/state.js"
import { formatTopologyTokens } from "../lib/messages/topology-surface.js"
import { resetSessionState } from "../lib/state/state.js"
import { resetOnCompaction } from "../lib/state/utils.js"
import { createA3Fixture, tool } from "./host-v2-a3-phaseb-fixture"
import { harness, id, row, request, usage, model as fixtureModel } from "./host-v2-services-fixture"

const replay = (r: number): any[] => [
    { id: "r-start", type: "step-start" },
    {
        id: "r-part",
        type: "reasoning",
        text: "",
        metadata: { openai: { reasoningEncryptedContent: "never-tokenize-this" } },
    },
    { id: "r-end", type: "step-finish", tokens: { reasoning: r } },
]
function write(f: ReturnType<typeof productionFixture>, count = 10_000) {
    setContextCount(f.state, {
        count,
        usagePct: Math.round((count / f.state.modelInputLimit!) * 100),
        provenance: "measured",
        basis: { kind: "establish" },
    })
}
function seedN(f: ReturnType<typeof productionFixture>, count: number, requiresPValuation = false) {
    ;(f.state as any).nextRequestEstimate = {
        count,
        currency: "test-projection",
        requiresPValuation,
        imageMediaTokens: 0,
    }
}
function expectedFigure(f: ReturnType<typeof productionFixture>, count: number) {
    const limit = f.state.modelInputLimit!
    return `ICM · [context: ~${formatTopologyTokens(count)}/${formatTopologyTokens(limit)} tokens (~${Math.round((count / limit) * 100)}%) | ~${formatTopologyTokens(Math.max(0, limit - count))} before model input limit, ICM-derived estimate]`
}

describe("CP-ctx-067 T13/T14/T17 — qualified current-context figure", () => {
    for (const exit of ["under-trigger", "image-only", "no-candidate", "withholding"] as const) {
        it(`T13: ${exit} retains the actual projection less its two allowances, after its own count write`, async () => {
            {
                // Actual Native publisher, not a manually adopted projectOverflow result.
                // Core's presentation owns its labels and the final request accounts for
                // ICM's bytes, so its two legacy allowance fields are genuinely zero.
                const h = await createA3Fixture({ carrier: "allow",
                    model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
                    change(config) {
                        if (exit === "no-candidate") config.contextAwareness.overflowProtection.excludedTools = ["read"]
                    } })
                try {
                    if (exit === "no-candidate")
                        h.append({ id: "msg_n_user", type: "user", text: "nonrecoverable source ".repeat(20000) })
                    if (exit === "withholding")
                        await h.complete("msg_n_large", undefined, [tool("call_n_large", "RECOVERABLE ".repeat(4000))])
                    if (exit === "image-only")
                        h.append({ id: "msg_n_image", type: "user", text: "image input",
                            files: [{ data: "AAAA", mime: "image/png", source: { type: "inline" } }] })
                    if (exit === "no-candidate" || exit === "withholding") h.window(20000)
                    const first = await h.prepare("msg_n_publish", 0, { finish: false })
                    const before = h.services.accounting.getFrame(h.sid)!.projection!
                    assert.equal(first.projection.overTrigger, exit === "no-candidate" || exit === "withholding")
                    if (exit === "image-only") assert.ok(before.components.imageMediaTokens > 0,
                        "the real host-converted image contributes its media allowance")
                    const outcome = await h.floor(first)
                    const current = await h.prepare("msg_n_publish", 0, { promote: false, finish: false })
                    const frame = h.services.accounting.getFrame(h.sid)!
                    const estimate = h.state().nextRequestEstimate
                    assert.ok(estimate, "every actual non-null Native projection produces N")
                    assert.equal(estimate.count, Math.max(0, current.projection.figure -
                        before.components.futureIcmInjection - before.components.messageIdTags))
                    assert.equal(estimate.imageMediaTokens, before.components.imageMediaTokens)
                    assert.equal(typeof estimate.currency, "string")
                    assert.equal(frame.figure, current.projection.figure)
                    if (exit === "withholding") {
                        assert.equal(outcome.floor.accepted, "commit")
                        assert.ok(h.state().overflowWithheldCallIds.size > 0, "actual Core withholding was adopted")
                    }
                } finally { await h.close() }
            }
        })
    }
    it("T13: disabled recovery keeps a fresh N but no trigger or accepted recovery batch", async () => {
        // CP074 §2.9 projects every attempt. Disabling recovery gates overTrigger,
        // not measurement; no-base and unknown-window remain separate negatives below.
        const h = await createA3Fixture({ carrier: "allow",
            model: { providerID: "openai", id: "gpt-6.1-sol" } as any })
        try {
            await h.prepare("msg_n_enabled")
            const prior = h.state().nextRequestEstimate!.count
            h.config.contextAwareness.overflowProtection.enabled = false
            h.window(12000)
            h.append({ id: "msg_disabled_growth", type: "user", text: "measurement growth ".repeat(2000) })
            const current = await h.prepare("msg_n_disabled", 0, { finish: false })
            const frame = h.services.accounting.getFrame(h.sid)!
            assert.equal(frame.counter.kind, "o200kBaseLiteral", "the actual qualified GPT kernel counted this request")
            assert.ok(frame.projection!.projected > frame.projection!.triggerThreshold, "not a confusable under-trigger request")
            assert.ok(current.projection.figure > prior, "the new N measures actual post-reading growth")
            assert.equal(h.state().nextRequestEstimate!.count, current.projection.figure)
            assert.equal(current.projection.overTrigger, false)
            assert.equal(h.state().stagedOps.length, 0)
            const records = h.core.drive.snapshot().entries
            assert.equal((await h.floor(current)).floor.accepted, "none")
            assert.deepEqual(h.core.drive.snapshot().entries, records)
            assert.equal(h.services.floorFacts(h.sid), undefined)
            assert.equal(h.state().overflowEventThisStep, false)
        } finally { await h.close() }
    })
    it("T13: R88 no current reading counts the actual full request without inventing a provider base", async () => {
        const h = await createA3Fixture({ carrier: "allow",
            model: { providerID: "openai", id: "gpt-6.1-sol" } as any })
        try {
            await h.prepare("msg_n_base_present")
            assert.ok(h.state().nextRequestEstimate!.count > 0, "the actual prior preparation published a usable N")
            // Public fixture input: absent current reading, not a scalar count write.
            const current = await h.prepare("msg_n_base_absent", 0, { reading: null })
            assert.ok(current.projection.figure > 0)
            assert.equal(current.projection.overTrigger, false)
            assert.equal(h.services.accounting.getFrame(h.sid)!.projection!.components.baseTokens, 0)
            assert.equal(h.state().contextAwareness.lastTokenCount, null, "the actual local full count is not provider usage")
            assert.equal(h.state().nextRequestEstimate!.count, current.projection.figure)
            assert.equal(h.services.floorFacts(h.sid), undefined)
            assert.equal(h.calls.afterFloor, 0)
        } finally { await h.close() }
    })
    it("T13: known base with unknown windows still measures fresh N but accepts no prepare recovery batch", async () => {
        // CP074 §2.9: an unknown input/context window removes the prepare trigger,
        // not the measurement. The late provider-failure path is not executed here.
        const h = await harness(undefined, { model: { providerID: "openai", id: "gpt-6.1-sol" } as typeof fixtureModel })
        try {
            const known = await h.prepare(), before = h.event("n_known_window", "small growth")
            await h.driver.context(before)
            const prior = await h.services.accounting.project({ ...known, assistantMessageID: before.assistantMessageID!, attempt: 0,
                revision: h.core.drive.snapshot().revision, request: { ...request(before.messages), system: before.system }, sources: h.sources(before) })
            assert.ok(prior.figure > 0)
            const facts = await h.prepare(h.reading, { context: 0, input: 0, output: 0, auto: false, buffer: 0, ceiling: Infinity })
            const event = h.event("n_unknown_window", "growth ".repeat(2000))
            await h.driver.context(event)
            const current = await h.services.accounting.project({ ...facts, assistantMessageID: event.assistantMessageID!, attempt: 0,
                revision: h.core.drive.snapshot().revision, request: { ...request(event.messages), system: event.system }, sources: h.sources(event) })
            const state = h.services.getState(facts.sessionID), frame = h.services.accounting.getFrame(facts.sessionID)!
            assert.equal(frame.counter.kind, "o200kBaseLiteral")
            assert.ok(current.figure > prior.figure, "actual post-reading growth is still measured without a known window")
            assert.equal(state.nextRequestEstimate!.count, current.figure)
            assert.equal(current.overTrigger, false)
            assert.equal(state.contextAwareness.managementPhaseActive, false)
            assert.equal(state.stagedOps.length, 0)
            const snapshot = h.core.drive.snapshot()
            const outcome = await h.core.drive.floor({ sessionID: facts.sessionID, mode: "prepare", revision: snapshot.revision,
                projected: current.figure, tailSeq: snapshot.rows.at(-1)!.seq })
            assert.equal(outcome.floor.accepted, "none")
            assert.deepEqual(h.core.drive.snapshot().entries, snapshot.entries)
            assert.equal(h.services.floorFacts(facts.sessionID), undefined)
        } finally { await h.close() }
    })
    it("T13: every count write clears N without adopting it as lastTokenCount", () => {
        const f = productionFixture()
        for (const basis of [
            { kind: "establish" },
            { kind: "carry" },
            { kind: "clear" },
        ] as const) {
            seedN(f, 18_000)
            setContextCount(f.state, { count: 7000, usagePct: 35, provenance: "derived", basis })
            assert.equal((f.state as any).nextRequestEstimate, null)
            assert.equal(f.state.contextAwareness.lastTokenCount, 7000)
        }
    })
    it("T13: session replacement and compaction retire transcript-local projection and replay identity", () => {
        for (const reset of [resetSessionState, resetOnCompaction]) {
            const f = productionFixture()
            seedN(f, 18_000)
            f.state.replayedRequestModel = { providerID: "old", modelID: "old" }
            reset(f.state)
            assert.equal(f.state.nextRequestEstimate, null)
            assert.equal(f.state.replayedRequestModel, null)
        }
    })
    it("T13: a real saved-state restore with empty process stores reconstructs N from the current transcript", async () => {
        const f = productionFixture()
        await f.compress([f.outputRef("keepAA")])
        await f.execute()
        const restored = await cold(f)
        assert.equal(restored.state.ordinaryRequestObservations.size, 0)
        assert.equal(restored.state.firstReadingIdentityMemo, null)
        assert.equal((restored.state as any).nextRequestEstimate, null)
        // The legacy serializer's transient-store assertions above remain direct
        // kernel checks. Native restart uses Core history, not that sidecar or a
        // transplanted SDK writer; prove its actual cold reader/publisher separately.
        const h = await createA3Fixture({ carrier: "allow",
            model: { providerID: "openai", id: "gpt-6.1-sol" } as any })
        try {
            await h.prepare("msg_n_before_cold")
            h.runtime.owner.sessions.clear()
            await h.core.drive.lifecycle({ type: "reconcile", sessionID: h.sid })
            assert.equal(h.state().nextRequestEstimate, null, "Core state did not persist a transcript-local N")
            await h.complete("msg_n_cold_growth", undefined, [{ type: "text", text: "growth ".repeat(1500) }])
            const current = await h.prepare("msg_n_after_cold")
            const projection = h.services.accounting.getFrame(h.sid)!.projection!
            assert.equal(h.state().nextRequestEstimate!.count, current.projection.figure -
                projection.components.futureIcmInjection - projection.components.messageIdTags)
        } finally { await h.close() }
    })
    it("T14: status, context-status and init-management use the same derived used, percent and headroom", async () => {
        const f = productionFixture()
        write(f)
        seedN(f, 14_321)
        const expected = expectedFigure(f, 14_321)
        assert.equal(formatContextFigure(f.state, f.config), expected)
        assert.ok(
            handleContextStatus({ state: f.state, config: f.config }).message.startsWith(
                `${buildPhaseIndicator(f.state, f.config)}\n${expected}`,
            ),
        )
        const init = await handleInitManagement({
            state: f.state,
            config: f.config,
            logger: f.logger,
            client: f.context.client,
            sessionId: f.state.sessionId!,
            messages: f.raw,
        })
        assert.ok(init.message.endsWith(expected))
        assert.equal(
            f.state.contextAwareness.lastTokenCount,
            10_000,
            "N never becomes the projection base",
        )
    })
    it("T14: staging's currently uses N; projected-after is withheld only when P valuation is required", async () => {
        const f = productionFixture()
        write(f)
        await f.body("prune", "bodyBB")
        seedN(f, 14_321, true)
        const mixed = buildQueuedProjectionLines(f.state, f.config, f.raw).join("\n")
        assert.match(mixed, /currently: ~72%/i)
        assert.doesNotMatch(mixed, /Projected after execution|over-management floor/)
        seedN(f, 14_321, false)
        const same = buildQueuedProjectionLines(f.state, f.config, f.raw).join("\n")
        assert.match(same, /Projected after execution:.*currently ~72%/)
        ;(f.state as any).nextRequestEstimate = null
        assert.match(
            buildQueuedProjectionLines(f.state, f.config, f.raw).join("\n"),
            /currently ~50%/,
        )
    })
    it("T17: N and all seven actual components reach the logger as flat numeric fields", async () => {
        const h = await createA3Fixture({ carrier: "allow",
            model: { providerID: "openai", id: "gpt-6.1-sol" } as any })
        try {
            await h.prepare("msg_n_log")
            const projection = h.services.accounting.getFrame(h.sid)!.projection!
            const entry = h.logs.find((entry) => entry.message === "Overflow projection")
            assert.ok(entry, "the actual Native publisher must emit the retained diagnostic or receive an explicit disposition")
            for (const [name, value] of Object.entries(projection.components)) assert.equal(entry.data[name], value, name)
            assert.equal(entry.data.nextRequestEstimate, h.state().nextRequestEstimate!.count)
        } finally { await h.close() }
    })
    it("T13: N retains the current bound projection currency and its actual E/P gate", async (t) => {
        // Real publisher proof, not a transaction builder installed onto scalar state.
        // The unknown route starts measured; actual management supplies the legacy HOLD.
        const h = await createA3Fixture({ carrier: "allow", change(config) {
            config.contextAwareness.thresholds.managementPhase = 1
        } })
        const observed: unknown[] = []
        try {
            const sample = async (name: string) => {
                const current = await h.prepare(`msg_n_currency_${name}`)
                const state = h.state(), transaction = state.overflowBoundEffects.transaction, estimate = state.nextRequestEstimate
                assert.ok(transaction, "the actual current accounting binder produced a transaction")
                assert.ok(estimate, "the actual project published N")
                assert.equal(estimate.count, current.projection.figure)
                assert.equal(estimate.currency, transaction.currency.identity)
                assert.equal(estimate.requiresPValuation, transaction.requiresPValuation)
                observed.push({ name, currency: transaction.currency.identity, gate: transaction.requiresPValuation,
                    origin: transaction.origin, provenance: state.contextAwareness.lastTokenCountProvenance,
                    held: state.contextAwareness.postManagementBaseline?.active === true })
                return structuredClone(transaction)
            }
            const measured = await sample("measured")
            assert.equal(measured.origin, "provider-measured")
            assert.equal(measured.requiresPValuation, true, "fresh unknown-route P differs from its legacy E")
            assert.equal(h.state().contextAwareness.managementPhaseActive, true, "actual capacity policy admitted management")
            await h.stage()
            assert.match(await h.execute("_n_currency"), /^Executed: 1 op/)
            const held = await sample("held")
            assert.equal(h.state().contextAwareness.postManagementBaseline?.active, true)
            assert.equal(h.state().contextAwareness.lastTokenCountProvenance, "derived")
            assert.equal(held.origin, "legacy-hold")
            assert.equal(held.requiresPValuation, false, "the actual legacy HOLD makes P equal E")
            assert.notEqual(held.currency.identity, measured.currency.identity, "N followed the current tuple, not the earlier request's currency")
            t.diagnostic(JSON.stringify(observed))
        } finally { await h.close() }
    })
    it("T13: an aborted Native preparation clears the previous step's N before returning", async () => {
        const h = await createA3Fixture({ carrier: "allow",
            model: { providerID: "openai", id: "gpt-6.1-sol" } as any })
        try {
            await h.prepare("msg_n_good")
            const state = h.state()
            assert.ok(state.nextRequestEstimate, "positive control: the real prior projection published N")
            const view = await h.context.view(h.sid, { presented: false })
            const changed = await h.context.commit(h.sid, { base: view.revision,
                author: { kind: "operator" }, records: [], state: view.state })
            assert.ok(changed.ok, "a real Core revision invalidates the quiet same-tuple selection")
            let failedReads = 0
            h.faults.view = async () => { failedReads++; throw new Error("fixture Core read refused") }
            await assert.rejects(h.prepare("msg_n_abort", 0, { finish: false }))
            assert.ok(failedReads > 0, "the real current request reached the failing Core source")
            assert.equal(state.nextRequestEstimate, null)
        } finally { await h.close() }
    })
})

async function transformCase(
    kind: "late" | "open" | "overflow" | "disabled" | "image" | "frozen",
    options: { activated?: boolean; checkpoint?: boolean } = {},
) {
    if (kind === "frozen") {
        const selected = { providerID: "openai", id: "gpt-6.1-sol" } as typeof fixtureModel
        const serving = { providerID: "openai", id: "gpt-4" } as typeof fixtureModel
        const h = await harness((config) => {
            config.contextAwareness.thresholds = { advisory: 0, managementPhase: 90, critical: 99 }
        }, { model: selected })
        try {
            const enrolled = await h.prepare()
            h.core.drive.reading({ assistantMessageID: id("reading"), tokens: { ...usage(), input: 79999 } })
            const reading = (await h.context.readings(enrolled.sessionID, {})).at(-1)!
            const first = await h.prepare(reading)
            h.core.drive.append(row(h.core.drive.snapshot().clock + 1, "frozen_growth", "assistant", { model: selected,
                content: [{ type: "text", text: "growth ".repeat(11000) }], time: { created: 400 } }))
            const facts = { ...first, model: serving, apiModelID: serving.id,
                capacity: { ...first.capacity, input: 100000, ceiling: 100000 } }
            await h.owner.registration.hooks.preRender(facts)
            const event = { ...h.event("capacity_frozen"), model: serving }
            event.messages.push({ id: id("frozen_growth"), role: "assistant",
                content: [{ type: "text", text: "growth ".repeat(11000) }] })
            await h.driver.context(event)
            await h.services.accounting.project({ ...facts, assistantMessageID: event.assistantMessageID!, attempt: 0,
                request: { ...request(event.messages), system: event.system }, sources: h.sources(event) })
            const state = h.services.getState(first.sessionID)
            assert.equal(state.modelLimitsFor?.apiModelId, serving.id, "actual current request differs from the real bound reading")
            assert.equal(state.ordinaryReadingIdentity?.modelId, selected.id,
                "the real copied/prepared reading belongs to the incompatible model alias")
            return { state, config: h.config, raw: [] as any[], output: event,
                entryFigure: state.nextRequestEstimate, nativeProjection: h.services.accounting.getFrame(first.sessionID)!.projection,
                events: h.details.map((entry) => ({ message: entry.text, fields: entry.data })),
                rendered: "" }
        } finally { await h.close() }
    }
    if (kind === "late" || kind === "open" || kind === "disabled" || kind === "image" || kind === "overflow") {
        const h = await createA3Fixture({ initialTotal: 80000, carrier: "allow",
            model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
            change(config) {
                config.contextAwareness.thresholds = { advisory: 0, managementPhase: kind === "disabled" ? 0 : 90, critical: 99 }
                config.contextAwareness.accumulationInterval.optimize = 500000
            } })
        try {
            h.window(100000)
            await h.prepare("msg_capacity_warm")
            const state = h.state()
            state.contextAwareness.activated = options.activated ?? false
            state.contextAwareness.managementPhaseActive = kind === "open"
            state.managementPhaseActiveLastStep = kind === "open"
            state.phaseReason = kind === "open" ? "optimization-checkpoint" : null
            state.assessmentCheckpointActive = options.checkpoint ?? true
            state.assessmentStepCounter = 2
            state.assessmentCompletePending = true
            state.initManagementUsedThisEpoch = true
            let entryFigure: typeof state.nextRequestEstimate | undefined
            const logger = h.toolContext.logger
            const info = logger.info.bind(logger)
            logger.info = (message, fields) => {
                if (message === "Management cycle entered") entryFigure = structuredClone(state.nextRequestEstimate)
                info(message, fields)
            }
            // Nonterminal growth, just as the original checkpoint precondition:
            // an independently completed response could legitimately close it first.
            if (kind === "image")
                h.append({ id: "msg_capacity_image", type: "user", text: "image input",
                    files: [{ data: "AAAA", mime: "image/png", source: { type: "inline" } }] })
            else h.append({ id: "msg_capacity_growth", type: "assistant", agent: "build",
                    model: { providerID: "openai", id: "gpt-6.1-sol" },
                    content: [{ type: "text", text: "growth ".repeat(11000) }] })
            let current = await h.prepare(kind === "overflow" ? "msg_capacity_entered" : "msg_capacity_current", 0, { finish: false })
            if (kind === "overflow") {
                assert.ok(entryFigure?.count != null && entryFigure.count >= 90000)
                assert.equal(current.projection.overTrigger, false, "establish capacity on a genuinely non-overflowing prior row")
                assert.equal(state.phaseReason, "capacity-threshold")
                h.append({ id: "msg_capacity_later_growth", type: "assistant", agent: "build",
                    model: { providerID: "openai", id: "gpt-6.1-sol" },
                    content: [{ type: "text", text: "growth ".repeat(18000) }] })
                current = await h.prepare("msg_capacity_current", 0, { finish: false })
                assert.equal(current.projection.overTrigger, true)
                const accepted = await h.floor(current)
                assert.equal(accepted.floor.accepted, "commit")
                current = await h.prepare("msg_capacity_current", 0, { promote: false, finish: false })
                assert.equal(h.state().overflowEventThisStep, true)
            }
            // Actual Native request/counter -> policy -> tail. Fixture facts only;
            // no hand-written N or replay of the retired host's second phase pass.
            const rendered = (current.event.tail ?? []).flatMap((message) => message.content)
                .filter((part): part is any => part.type === "text").map((part) => part.text).join("\n")
            return { state, config: h.config, raw: [] as any[], output: current.event, entryFigure,
                nativeProjection: h.services.accounting.getFrame(h.sid)!.projection,
                events: h.logs.map((entry) => ({ message: entry.message, fields: entry.data })), rendered }
        } finally { await h.close() }
    }
    throw new Error(`unhandled transformCase kind: ${kind}`)
}

describe("CP-ctx-067 T15/T16 — entry and hold on N", () => {
    it("T15: late entry sets every explicit entry effect and builds the map, address map and directive that step", async () => {
        const f = await transformCase("late")
        assert.equal(f.state.contextAwareness.lastTokenCount, 80_000)
        assert.equal(f.state.contextAwareness.managementPhaseActive, true)
        assert.equal(f.state.contextAwareness.activated, true)
        assert.equal(f.state.managementPhaseEntryThisStep, true)
        assert.equal(f.state.phaseReason, "capacity-threshold")
        assert.equal(f.state.assessmentCheckpointActive, false)
        assert.equal(f.state.assessmentStepCounter, 0)
        assert.equal(f.state.assessmentCompletePending, false)
        assert.equal(f.state.accumulationCounter, 0)
        assert.equal(f.state.accumulationAnchor, 80_000)
        assert.equal(f.state.accumulationAnchor, 80_000, "late entry anchors ordinary, not projection, count")
        assert.equal(f.state.initManagementUsedThisEpoch, false)
        assert.ok(
            f.events.some(
                (e) =>
                    e.message === "Management cycle entered" &&
                    typeof e.fields === "object" &&
                    e.fields !== null &&
                    "source" in e.fields &&
                    e.fields.source === "capacity-figure",
            ),
        )
        assert.ok(f.state.manageableIdMap.size > 0)
        assert.ok(f.state.observationSpine)
        assert.match(f.rendered, /<context-topology>\n/)
        assert.match(f.rendered, /MANAGEMENT PHASE.*— capacity/)
    })
    it("T15 review SHOULD-1: standard entry logs remain visible to the field census; companions follow their own conditions", async () => {
        for (const activated of [false, true])
            for (const checkpoint of [false, true]) {
                const f = await transformCase("late", { activated, checkpoint })
                const entries = f.events.filter((e) => e.message === "Management cycle entered")
                assert.equal(entries.length, 1)
                const fields = entries[0].fields
                assert.deepEqual(
                    Object.keys(fields).slice(0, 3),
                    ["thresholdPct", "cycleCount", "phaseReason"],
                    "strict cycles/timeline field readers require this prefix order",
                )
                assert.equal(fields.phaseReason, "capacity-threshold")
                assert.equal(fields.source, "capacity-figure")
                assert.equal(fields.cycleCount, f.state.contextAwareness.managementCycleCount)
                // Native final projection legitimately prices the newly added tail
                // after this event. Check the REAL entry-time figure, observed at
                // emission, not a later value from a different request scope.
                assert.equal(fields.figure, f.entryFigure!.count)
                assert.equal(fields.storedCount, 80_000)
                assert.equal(fields.thresholdPct, Math.round((fields.figure / 100_000) * 100))
                assert.ok(
                    fields.thresholdPct >= 90,
                    "the entry logs N's crossing, not the 80% stored reading",
                )
                assert.equal(
                    f.events.filter((e) => e.message === "ICM activated — capacity threshold event")
                        .length,
                    activated ? 0 : 1,
                )
                // The old host's checkpoint boolean was also its lifetime. Native
                // first-sight can consume that lifetime before late entry. Preserve
                // the exact companion-log predicate on its REAL retained phase
                // kernel, separately from the actual Native entry/census above.
                const phase = createSessionState()
                phase.agentName = "build"
                phase.resolvedMode = "optimize"
                phase.modelContextLimit = phase.modelInputLimit = 100000
                phase.contextAwareness.usableCapacity = 100000
                phase.contextAwareness.activated = activated
                phase.assessmentCheckpointActive = checkpoint
                setContextCount(phase, { count: 80000, usagePct: 80, provenance: "measured", basis: { kind: "establish" } })
                phase.nextRequestEstimate = { ...f.entryFigure! }
                const companion: string[] = []
                const phaseLogger: any = { info: (message: string) => companion.push(message), warn() {} }
                enterCapacityPhaseOnFigure(phase, f.config, phaseLogger, false)
                assert.equal(phase.contextAwareness.managementPhaseActive, true)
                assert.equal(companion.filter((message) => message === "Assessment closed — capacity threshold override").length,
                    checkpoint ? 1 : 0)
                const census = /Management cycle entered \|.*phaseReason=([\w-]+)/
                const line =
                    `${entries[0].message} | ` +
                    Object.entries(fields)
                        .map(([key, value]) => `${key}=${value}`)
                        .join(" ")
                assert.equal(census.exec(line)?.[1], "capacity-threshold")
                assert.equal(
                    census.test(
                        line.replace("Management cycle entered", "Management phase entered"),
                    ),
                    false,
                    "old, confusable label is not a census entry",
                )
            }
    })
    for (const kind of ["open", "overflow", "disabled", "image", "frozen"] as const) {
        it(kind === "overflow" ? "T15: an earlier context crossing keeps capacity origin when accepted overflow nests" :
            `T15: ${kind} does not create a late capacity entry`, async () => {
            const f = await transformCase(kind)
            if (kind === "open") {
                assert.equal(f.state.phaseReason, "optimization-checkpoint")
                assert.equal(f.state.managementPhaseEntryThisStep, false)
            } else if (kind === "overflow") {
                // R91 gives a simultaneous fresh crossing to overflow. Here the
                // real capacity entry already happened on a below-trigger row.
                assert.ok(f.entryFigure!.count >= 90000, "the earlier actual policy figure crossed first")
                assert.equal(f.state.phaseReason, "capacity-threshold")
                assert.equal(f.state.contextAwareness.managementPhaseActive, true)
                assert.equal(f.events.filter((event) => event.message === "Management cycle entered").length, 1)
            }
            else assert.equal(f.state.contextAwareness.managementPhaseActive, false)
            if (kind === "image" || kind === "frozen") {
                if (f.nativeProjection) {
                    assert.ok(f.nativeProjection.projected >= 90000,
                        "the actual Native figure crossed; a below-threshold negative proves no guard")
                    if (kind === "image") assert.ok(f.nativeProjection.components.imageMediaTokens > 0)
                } else {
                    const fields = f.events.find((e) => e.message === "Overflow projection")!.fields
                    assert.ok(
                        typeof fields === "object" &&
                            fields !== null &&
                            "projected" in fields &&
                            typeof fields.projected === "number",
                        "Overflow projection event must supply numeric projected field",
                    )
                    assert.ok(fields.projected - 3000 - f.raw.length * 10 >= 90000,
                        "the figure really crossed; a below-threshold negative proves no guard")
                }
            }
        })
    }
    it("T15: below-capacity context plus final-only growth creates a genuine overflow origin without another row clock", async () => {
        const h = await createA3Fixture({ initialTotal: 80000, carrier: "allow",
            model: { providerID: "openai", id: "gpt-6.1-sol" } as any,
            change(config) {
                config.contextAwareness.thresholds = { advisory: 0, managementPhase: 90, critical: 99 }
                config.contextAwareness.accumulationInterval.optimize = 500000
            } })
        try {
            h.window(100000)
            await h.prepare("msg_final_growth_warm")
            let policyFigure: number | undefined
            // The same 29K growth as the context-crossing arm, but added only AFTER
            // context policy/label finishing through the fixture's existing final-request hook.
            const mutate: NonNullable<Parameters<typeof h.prepare>[2]>["mutate"] = (request) => {
                policyFigure = h.state().nextRequestEstimate?.count
                request.messages.push({ role: "user", content: [{ type: "text", text: "growth ".repeat(29000) }] })
            }
            const first = await h.prepare("msg_final_growth", 0, { finish: false, mutate })
            const frame = h.services.accounting.getFrame(h.sid)!
            assert.equal(frame.counter.kind, "o200kBaseLiteral")
            assert.ok(policyFigure! < 90000, "the actual context figure stayed below capacity")
            assert.equal(h.state().contextAwareness.managementPhaseActive, false)
            assert.equal(h.state().phaseReason, null)
            assert.equal(first.projection.overTrigger, true, "only final-request growth crossed the transport floor")
            assert.equal((await h.floor(first)).floor.accepted, "commit")
            const clock = h.calls.reconcile
            await h.prepare("msg_final_growth", 0, { promote: false, mutate })
            assert.equal(h.state().phaseReason, "overflow")
            assert.equal(h.state().contextAwareness.managementPhaseActive, true)
            assert.equal(h.state().overflowEventThisStep, true)
            assert.ok(h.core.drive.snapshot().entries.some((entry) => (entry.record.meta as any)?.kind === "withholding"))
            assert.equal(h.services.floorFacts(h.sid)!.acceptedReceipts[0].assistantMessageID, "msg_final_growth")
            assert.equal(h.calls.afterFloor, 1)
            assert.equal(h.calls.reconcile, clock, "accepted-floor same-row rendering spends no policy step")
            await h.prepare("msg_final_growth", 1, { promote: false, mutate })
            assert.equal(h.calls.reconcile, clock)
            assert.equal(h.calls.afterFloor, 1)
        } finally { await h.close() }
    })
    it("T16: N vetoes a consumed execute exit, stays at sunset zero for six steps, then closes by remaining tiers", () => {
        const f = productionFixture()
        f.state.modelContextLimit = f.state.modelInputLimit = 100_000
        f.state.contextAwareness.usableCapacity = 100_000
        f.state.contextAwareness.activated = true
        f.state.phaseHadManagementTool = true
        f.state.executeCompletedPendingExit = true
        ;(f.raw.at(-1)!.info as any).tokens.input = 79_999
        for (let i = 0; i < 6; i++) {
            updateContextUsage(f.state, f.config, f.logger, f.raw, new Set(), false)
            seedN(f, 95_000)
            insertManagementContext(f.state, f.config, f.logger, structuredClone(f.raw))
            assert.equal(f.state.contextAwareness.managementPhaseActive, true)
            assert.equal(f.state.executeCompletedPendingExit, false)
            assert.equal(f.state.stepsSinceManagement, 0)
        }
        for (let i = 0; i < f.config.contextAwareness.sunsetSteps; i++) {
            updateContextUsage(f.state, f.config, f.logger, f.raw, new Set(), false)
            seedN(f, 85_000)
            insertManagementContext(f.state, f.config, f.logger, structuredClone(f.raw))
            assert.equal(
                f.state.contextAwareness.managementPhaseActive,
                i < f.config.contextAwareness.sunsetSteps - 1,
            )
        }
    })
    it("T16: applied reset site (b) waits for low N; a newer staged tail still holds it", async () => {
        const f = productionFixture()
        f.state.contextAwareness.activated = true
        f.state.resetActive = true
        f.state.phaseHadManagementTool = true
        f.state.cooldownPending = true
        f.state.lastExitTier = 3
        seedN(f, 19_000)
        insertManagementContext(f.state, f.config, f.logger, structuredClone(f.raw))
        assert.equal(f.state.resetActive, true)
        assert.equal(f.state.resetCount, 0)
        await f.body("prune", "bodyBB")
        const tail = [...f.state.stagedOps]
        f.state.cooldownPending = true
        f.state.lastExitTier = 3
        seedN(f, 15_000)
        insertManagementContext(f.state, f.config, f.logger, structuredClone(f.raw))
        assert.equal(f.state.resetActive, true)
        assert.deepEqual(f.state.stagedOps, tail)
        f.state.stagedOps = []
        f.state.cooldownPending = true
        f.state.lastExitTier = 3
        insertManagementContext(f.state, f.config, f.logger, structuredClone(f.raw))
        assert.equal(f.state.resetActive, false)
        assert.equal(f.state.resetCount, 1)
    })
})

import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { deepCloneConfig, defaultConfig } from "../lib/config.js"
import { createSessionState, restoreFromPersistence } from "../lib/state/state.js"
import { syncToolCache } from "../lib/state/tool-cache.js"
import { stepChronology } from "../lib/state/utils.js"
import { createCompressTool } from "../lib/tools/compress.js"
import { createExecuteTool } from "../lib/tools/execute.js"
import { createDistillTool } from "../lib/tools/distill.js"
import { createPruneTool } from "../lib/tools/prune.js"
import { applyManagement } from "../lib/messages/apply-management.js"
import { buildManagementActiveView } from "../lib/messages/target-classification.js"
import { buildRawMessageIndex, getCanonicalBody } from "../lib/messages/active-representation.js"
import { validateOutputAuthorityCandidateGraph } from "../lib/state/output-authority-candidate-graph.js"
import { createSessionForkedHandler } from "../lib/fork.js"
import type { OrdinaryCounterRegistry } from "../lib/accounting/ordinary-body-counter.js"
import type { ManageToolContext } from "../lib/tools/types.js"
import type { OrdinaryReadingIdentity, SessionState, WithParts } from "../lib/state/types.js"
import { LEGACY_MANAGED_PROTECTION } from "./legacy-protection-fixture.js"

// The v6 subprocess overlays the real pinned producer. CP-ctx-053's ordinary-currency helpers
// did not exist at that pin and are not a dependency of the historical producer, so do not pull
// their current dependency graph into the old module realm. Every current/mutation run loads the
// real helpers normally; only the explicit v6 overlay uses the pre-CP053 state shape.
const epochFixture = process.env.CP054_TEST_OVERLAY === "v6"
    ? null
    : await import("./ordinary-epoch-fixture.js")
const TEST_EXACT_READING = epochFixture?.TEST_EXACT_READING ?? {
    providerId: "test",
    modelId: "test",
    apiModelId: "test-api",
}

// Neutral raw host transcript plus the real public tools. No compiler/binder/graph seeding.
// Durable calls run only under the project's test-process XDG preload.
export function toolPart(callID: string, tool = "read", output = `RAW ${callID} `.repeat(40), input: unknown = {}) {
    return { id: `p-${callID}`, type: "tool", callID, tool, state: {
        status: "completed", input, output, title: tool, metadata: {}, time: { start: 1, end: 2 },
    } }
}

export function message(id: string, created: number, parts: unknown[], role = "assistant") {
    return { info: { id, role, time: { created }, agent: "test",
        providerID: "test", modelID: "test", model: { providerID: "test", modelID: "test" } }, parts } as unknown as WithParts
}

export const text = (id: string, value: string) => ({ id, type: "text", text: value })
export const RENDER_NOW = 1_800_000_000_000

export function productionFixture(options: {
    identity?: OrdinaryReadingIdentity
    ordinaryCounters?: OrdinaryCounterRegistry
} = {}) {
    assert.equal(process.env.ICM_TEST_XDG_ISOLATED, "1")
    const identity = options.identity ?? TEST_EXACT_READING
    const state = createSessionState(options.ordinaryCounters)
    // Owning-currency story (b), EXACT: this fixture drives execute-management, sweep and overflow
    // applies, so it models the production shape — a valid `apiModelId` plus a forward observation
    // per owning request (recorded in `own()` below). Every authored transcript alias is rewritten
    // to `identity` below, so both the neutral default and modern-counter tests corroborate.
    epochFixture?.establishTestOrdinaryEpoch(state, identity)
    state.sessionId = `cp054-proof-${randomUUID()}`
    state.agentName = "test"
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.lastTokenCount = 10_000
    state.contextAwareness.usableCapacity = 20_000
    state.modelContextLimit = state.modelInputLimit = 20_000
    state.managementEntryTokenCount = 10_000
    const config = deepCloneConfig(defaultConfig)
    config.manageNotification = "off"
    config.contextAwareness.stepProtection = 0
    config.stepProtection.enabled = false
    config.tools.settings.protectedTools = []
    config.tools.compress.protectedTools = []
    config.protectedFilePatterns = []
    // CP-ctx-067 Part A: the block and distilled-output relations were hard-wired when these
    // proofs were written; set them on explicitly through the shared legacy fixture.
    Object.assign(config, LEGACY_MANAGED_PROTECTION)
    config.compactionAuto = false
    config.contextAwareness.overflowProtection.safetyMargin = 100
    config.contextAwareness.overflowProtection.operationalRoom = 100
    let raw = [
        message("opening", 1, [text("opening-text", "earlier request")], "user"),
        message("R1", 2, [text("r1-text", "removable first message ".repeat(20))]),
        message("P", 3, [toolPart("keepAA"), toolPart("bodyBB")]),
        message("R2", 4, [text("r2-text", "removable second message ".repeat(20))]),
        message("instruction", 5, [text("instruction-text", "current request")], "user"),
        message("body-author", 6, [toolPart("distill-call", "extract-distill", ""), toolPart("prune-call", "prune", "")]),
        message("prior-execute", 7, [toolPart("prior-execute-call", "execute-management", "")]),
        message("compress-author", 8, [toolPart("compress-call", "compress", ""), toolPart("compress-second", "compress", "")]),
        message("execute-author", 9, [toolPart("execute-call", "execute-management", "")]),
    ]
    ;(raw.at(-1)!.info as any).tokens = { input: 10_000, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }
    for (const m of raw) {
        const info = m.info as any
        info.sessionID = state.sessionId
        info.providerID = identity.providerId
        info.modelID = identity.modelId
        info.model = { providerID: identity.providerId, modelID: identity.modelId }
    }
    const accept = (messageID: string) => {
        const selected = raw.find((m) => m.info.id === messageID)
        assert.ok(selected, `raw reading ${messageID} exists`)
        epochFixture?.establishExactAcceptedReading(state, selected, identity)
    }
    accept("execute-author")
    const events: Array<{ level: string; message: string; fields: any }> = []
    const logger: any = {
        debug(message: string, fields: any) { events.push({ level: "debug", message, fields }) },
        info(message: string, fields: any) { events.push({ level: "info", message, fields }) },
        warn(message: string, fields: any) { events.push({ level: "warn", message, fields }) },
        error(message: string, fields: any) { events.push({ level: "error", message, fields }) },
        forSession() { return logger },
    }
    const client: any = { session: { messages: async ({ path }: any) => {
        assert.equal(path.id, state.sessionId)
        return { data: raw }
    }, prompt: async () => {} }, tui: { showToast: async () => {} } }
    const context = { client, config, logger, workingDirectory: "", getState: () => state } as ManageToolContext
    const callContext = (messageID: string, callID: string): any => ({
        sessionID: state.sessionId, messageID, callID, agent: "test", directory: "", worktree: "",
        abort: new AbortController().signal, metadata() {}, ask: async () => {},
    })
    const ref = (id: string) => {
        const index = raw.findIndex((m) => m.info.id === id)
        assert.ok(index >= 0, `raw message ${id} exists`)
        return state.messageRefs.byRawId.get(id) ?? `msg${String(index).padStart(4, "0")}`
    }
    const outputRef = (callID: string) => {
        const parent = raw.find((m) => m.parts.some((p) => p.type === "tool" && p.callID === callID))
        assert.ok(parent, `raw call ${callID} exists`)
        const result = `${ref(parent.info.id)}-${callID.slice(0, 6)}`
        state.manageableIdMap.set(result, callID)
        return result
    }
    const ready = () => {
        state.contextAwareness.managementPhaseActive = true
        state.currentStep = stepChronology(state, raw, new Set()).total
        syncToolCache(state, config, logger, raw, new Set())
    }
    // Story (b)'s forward evidence, recorded through the real `chat.params` hook for the request
    // that authored this tool call. Deliberately a no-op for an id absent from `raw`: an
    // absent-executor case must keep its missing forward evidence or it discriminates nothing.
    const own = async (messageID: string) => {
        if (epochFixture && raw.some((m) => m.info.id === messageID)) {
            await epochFixture.establishExactOwningCurrency(state, [messageID], identity)
        }
    }
    // A scalar overwrite is not a provider reading. Tests establishing a new measured basis
    // after an application append an actual response, record its request and run real sync.
    // Keep imports lazy: the pinned v6 overlay does not have these current-currency helpers.
    let readingSequence = 0
    const freshReading = async (count: number) => {
        assert.ok(epochFixture, "fresh readings use the current producer, not the historical overlay")
        assert.ok(count > 1)
        const id = `fresh-reading-${++readingSequence}`
        const created = Math.max(...raw.map((m) => m.info.time.created)) + 1
        const tokens = { input: count - 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }
        const reading = message(id, created, [
            { id: `prt_${id}_start`, type: "step-start" },
            { id: `prt_${id}_finish`, type: "step-finish", tokens },
        ])
        Object.assign(reading.info, { sessionID: state.sessionId, providerID: identity.providerId,
            modelID: identity.modelId, tokens })
        raw.push(reading)
        await epochFixture.observeTestReadingRequest(state, id, identity)
        // This fixture accepts a response; it does NOT prepare an outgoing request. The full
        // hook also caches that request's P transaction, which is the wrong observation here.
        // Use the same ordinary producer/applier, including its journal reconciliation.
        const { selectProviderReading, computeReconciliation } = await import("../lib/messages/sync.js")
        const { observeReadingCurrency } = await import("../lib/state/reading-provenance.js")
        const { applyContextUsageTransition } = await import("../lib/hooks.js")
        const { ensureEnrolledContextAwarenessPolicy } = await import("../lib/config.js")
        const { computeJournalReconciliation } = await import("../lib/messages/journal-reconciliation.js")
        const { resolveOverflowCounter } = await import("../lib/messages/overflow-protection.js")
        const { deriveCurrentCompressionSnapshot } = await import("../lib/messages/apply-management.js")
        const selected = selectProviderReading(raw)
        assert.ok(selected)
        const policy = ensureEnrolledContextAwarenessPolicy(state, config.contextAwareness, () => {})
        assert.ok(policy)
        const counter = resolveOverflowCounter(config, raw)
        const currency = observeReadingCurrency(state, raw, selected)
        assert.ok(currency, "the actual usage-bearing response has ordinary currency")
        const outcome = computeReconciliation({
            state, config, policy, messages: raw, selectedReading: selected,
            compressionOmittedMessageIds: deriveCurrentCompressionSnapshot(state, raw).view.omittedMessageIds,
            isNewTurn: false, ordinaryCurrency: currency,
            journalReconciliation: (cutoff) => computeJournalReconciliation({ state, messages: raw, counter, cutoff }),
        })
        assert.ok(outcome.readingUsable)
        applyContextUsageTransition(state, outcome.transition)
        assert.equal(state.acceptedReadingBinding?.reading.messageId, id, "the actual response was accepted")
        assert.equal(state.contextAwareness.postManagementBaseline, null, "the new response releases any old HOLD")
        assert.equal(state.contextAwareness.lastTokenCount, count)
        return reading
    }
    return {
        state, config, logger, events, context, callContext, ref, outputRef, ready, own, accept, freshReading,
        get raw() { return raw }, set raw(value: WithParts[]) { raw = value },
        async compress(preserve: string[] = [], start = "R1", end = "R2", second = false, summary = "SUMMARY PROOF") {
            ready()
            await own("compress-author")
            return createCompressTool(context).execute({ topic: "CP054 proof", content: {
                startId: ref(start), endId: ref(end), summary,
            }, preserve }, callContext("compress-author", second ? "compress-second" : "compress-call"))
        },
        async execute(exact = true, prior = false) {
            const owner = prior ? "prior-execute" : "execute-author"
            await own(owner)
            return createExecuteTool(context).execute({}, callContext(
                owner,
                exact ? prior ? "prior-execute-call" : "execute-call" : "absent-execute-call",
            ))
        },
        async body(tool: "prune" | "extract-distill", callID: string) {
            ready()
            await own("body-author")
            const id = outputRef(callID)
            if (tool === "prune") return createPruneTool(context).execute({ ids: [id] }, callContext("body-author", "prune-call"))
            return createDistillTool(context).execute({ targets: [{ id, distillation: `PRIOR REPLACEMENT ${callID}` }] }, callContext("body-author", "distill-call"))
        },
    }
}

export function observe(f: Pick<ReturnType<typeof productionFixture>, "state" | "config" | "logger">, raw: WithParts[]) {
    const untouched = structuredClone(raw)
    const model = structuredClone(raw)
    // Only synthetic-message creation time is volatile; hold the render clock equal across
    // independent old/current renderers rather than deleting a field from the comparison.
    const now = Date.now
    try { Date.now = () => RENDER_NOW; applyManagement(f.state, f.logger, f.config, model) }
    finally { Date.now = now }
    const index = buildRawMessageIndex(raw)
    const replay = validateOutputAuthorityCandidateGraph(f.state.outputAuthority, index)
    const table = buildManagementActiveView(f.state, raw, index.orderedToolCallIds)
    assert.deepEqual(raw, untouched, "canonical rendering never mutates raw evidence")
    return { model, replay, table, output(callID: string) {
        const part = model.flatMap((m) => m.parts).find((p) => p.type === "tool" && p.callID === callID)
        return part?.type === "tool" && part.state.status === "completed" ? part.state.output : undefined
    }, body(callID: string) { const active = table.get(callID); return active ? getCanonicalBody(active) : undefined } }
}

export async function cold(f: ReturnType<typeof productionFixture>, raw = f.raw) {
    const state = createSessionState()
    state.sessionId = f.state.sessionId
    assert.ok(await restoreFromPersistence(state, f.state.sessionId!, f.logger, raw))
    assert.equal(state.persistedStateUnreadable, null)
    return { state, config: f.config, logger: f.logger }
}

export async function forkAndCold(f: Pick<ReturnType<typeof productionFixture>, "state" | "config" | "logger">, raw: WithParts[]) {
    const targetSessionID = `${f.state.sessionId}-child-${randomUUID()}`
    const childRaw = structuredClone(raw)
    const messageIDMap: Record<string, string> = {}
    const partIDMap: Record<string, string> = {}
    for (const m of childRaw) {
        messageIDMap[m.info.id] = `child-${m.info.id}`
        m.info.id = messageIDMap[m.info.id]
        for (const p of m.parts) { partIDMap[p.id] = `child-${p.id}`; p.id = partIDMap[p.id] }
    }
    const sessions = new Map<string, SessionState>([[f.state.sessionId!, f.state]])
    const client: any = { session: { messages: async ({ path }: any) => ({ data: path.id === targetSessionID ? childRaw : raw }) } }
    await createSessionForkedHandler(client, sessions, f.logger)({ sourceSessionID: f.state.sessionId!, targetSessionID,
        messageIDMap, partIDMap, copiedCallIDs: raw.flatMap((m) => m.parts.flatMap((p) => p.type === "tool" ? [p.callID] : [])),
    })
    const child = createSessionState()
    child.sessionId = targetSessionID
    assert.ok(await restoreFromPersistence(child, targetSessionID, f.logger, childRaw), "real fork handler published a loadable child")
    assert.equal(child.persistedStateUnreadable, null)
    return { state: child, config: f.config, logger: f.logger, raw: childRaw }
}

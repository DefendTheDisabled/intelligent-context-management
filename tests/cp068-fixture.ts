/**
 * CP-ctx-068 shared fixture: a once-compacted session transcript and a restart harness.
 *
 * Every restored-state helper restores into a FRESH `createSessionState()` with empty in-process
 * stores (no forward observations, no reading identity) — the restart rule's cascade. A test
 * that wants live recovery or a record made after the restore says so itself.
 *
 * Times (storage order):
 *   u1 @10 · a1 @20 (c-old, hidden)                       ← hidden by the compaction
 *   u2 @100 · a2 @110 (c-tail)                            ← retained tail (tail_start_id = u2)
 *   U @140 (compaction part) · S @150 (summary)           ← T = 150, hiddenBefore = 100
 *   u3 @200 · a3 @210 (c-new)                             ← after the compaction
 */
import assert from "node:assert/strict"
import { createSessionState, restoreFromPersistence } from "../lib/state/state.js"
import { createReadingProvenanceHandler } from "../lib/state/reading-provenance.js"
import { updateContextUsage } from "../lib/hooks.js"
import { ensureEnrolledContextAwarenessPolicy } from "../lib/config.js"
import { saveSessionState } from "../lib/state/persistence.js"
import { observeReadingCurrency } from "../lib/state/reading-provenance.js"
import { selectProviderReading } from "../lib/messages/sync.js"
import { handleSweepCommand } from "../lib/commands/sweep.js"
import type { OrdinaryCounterRegistry } from "../lib/accounting/ordinary-body-counter.js"
import type { SessionState, WithParts } from "../lib/state/types.js"

export const A = { providerId: "anthropic", modelId: "alias-a", apiModelId: "claude-opus-5" }
export const B = { ...A, modelId: "alias-b", apiModelId: "claude-sonnet-5" }
export const T = 150
export const HIDDEN_BEFORE = 100

export function makeLogger() {
    const events: Array<{ level: string; message: string; fields: any }> = []
    const logger: any = {
        events,
        debug(message: string, fields: any) { events.push({ level: "debug", message, fields }) },
        info(message: string, fields: any) { events.push({ level: "info", message, fields }) },
        warn(message: string, fields: any) { events.push({ level: "warn", message, fields }) },
        error(message: string, fields: any) { events.push({ level: "error", message, fields }) },
        forSession() { return logger },
        saveContext() {},
    }
    return logger
}

export const config: any = {
    manageNotification: "off", manageNotificationType: "chat", protectedFilePatterns: [],
    protectedUserMessages: true, compactionAuto: false,
    hostPermissions: { agentToolPermissions: new Map() },
    commands: { enabled: true, protectedTools: [] },
    stepProtection: { enabled: false, steps: 0 },
    tools: { settings: { protectedTools: [] }, prune: { permission: "allow" },
        distill: { permission: "allow" }, compress: { permission: "allow", protectedTools: [] } },
    contextAwareness: {
        enabled: true, mode: "optimize", modeAutoThreshold: 400_000, disabledAgents: [], agentOverrides: {},
        thresholds: { advisory: 0, managementPhase: 90, critical: 94 },
        accumulationInterval: { cyclic: 0, optimize: 150_000 }, assessmentStepLimit: 3,
        hardFloor: { enabled: false, retentionPct: 0.5 }, sunsetSteps: 6,
        overflowProtection: { enabled: false }, reset: { enabled: false }, promotion: { enabled: true },
    },
}

let sequence = 0
export function newSessionId(tag: string): string {
    return `ses_cp068_${tag}_${process.pid}_${++sequence}`
}

export function userMessage(sid: string, id: string, created: number, parts?: any[]): WithParts {
    return {
        info: { id, sessionID: sid, role: "user", time: { created }, agent: "test-agent",
            model: { providerID: A.providerId, modelID: A.modelId } },
        parts: parts ?? [{ id: `${id}-text`, type: "text", text: `request ${id}` }],
    } as unknown as WithParts
}

export function toolPart(callID: string, tool = "read", output = `BODY ${callID} `.repeat(30)) {
    return { id: `p-${callID}`, type: "tool", callID, tool,
        state: { status: "completed", input: {}, output, title: tool, metadata: {}, time: { start: 1, end: 2 } } }
}

export function assistantMessage(
    sid: string,
    id: string,
    created: number,
    options: { tools?: any[]; tokens?: number | null; model?: typeof A; summary?: boolean; finish?: string | null;
        error?: unknown; parentID?: string; stepFinish?: boolean } = {},
): WithParts {
    const model = options.model ?? A
    const info: any = { id, sessionID: sid, role: "assistant", providerID: model.providerId, modelID: model.modelId,
        time: { created }, agent: "test-agent", parentID: options.parentID ?? "unknown-parent" }
    if (options.tokens !== null) {
        info.tokens = { input: (options.tokens ?? 50_000) - 100, output: 100, reasoning: 0, cache: { read: 0, write: 0 } }
    }
    if (options.summary) info.summary = true
    if (options.finish !== null) info.finish = options.finish ?? "stop"
    if (options.error !== undefined) info.error = options.error
    const parts: any[] = [...(options.tools ?? [])]
    if (options.stepFinish !== false) parts.push({ id: `${id}-finish`, type: "step-finish" })
    return { info, parts } as unknown as WithParts
}

/** The once-compacted transcript in storage order, and its `filterCompacted` view. */
export function compactedTranscript(sid: string, options: { summary?: Partial<{ finish: string | null; error: unknown }>;
    post?: boolean; tail?: boolean } = {}) {
    const u1 = userMessage(sid, "u1", 10)
    const a1 = assistantMessage(sid, "a1", 20, { tools: [toolPart("c-old"), toolPart("prune-a1", "prune", "")], tokens: 40_000 })
    const u2 = userMessage(sid, "u2", 100)
    const a2 = assistantMessage(sid, "a2", 110, { tools: [toolPart("c-tail"), toolPart("prune-a2", "prune", "")], tokens: 60_000 })
    const U = userMessage(sid, "U", 140, [{ id: "U-compaction", type: "compaction", auto: false,
        ...(options.tail === false ? {} : { tail_start_id: "u2" }) }])
    const S = assistantMessage(sid, "S", 150, { summary: true, parentID: "U", tokens: 20_000,
        finish: options.summary?.finish === undefined ? "stop" : options.summary.finish,
        ...(options.summary && "error" in options.summary ? { error: options.summary.error } : {}),
        tools: [{ id: "S-text", type: "text", text: "summary of the earlier conversation" }] })
    const u3 = userMessage(sid, "u3", 200)
    const a3 = assistantMessage(sid, "a3", 210, { tools: [toolPart("c-new"), toolPart("prune-a3", "prune", "")], tokens: 30_000 })
    const storage = options.post === false ? [u1, a1, u2, a2, U, S] : [u1, a1, u2, a2, U, S, u3, a3]
    const filtered = options.post === false ? [U, S, u2, a2] : [U, S, u2, a2, u3, a3]
    return { u1, a1, u2, a2, U, S, u3, a3, storage, filtered }
}

/** A production-shaped revision authored by a prune call in `author` (tool-call commit + key). */
export function timedPruneRevision(author: WithParts, storage: readonly WithParts[]) {
    const callId = `prune-${author.info.id}`
    const messageOrdinal = storage.findIndex((m) => m.info.id === author.info.id)
    const partIndex = author.parts.findIndex((p: any) => p.callID === callId)
    assert.ok(messageOrdinal >= 0 && partIndex >= 0, "premise: the authoring prune call is in storage")
    return {
        representation: { kind: "prune" as const },
        source: "prune" as const,
        commit: { kind: "tool-call" as const, messageId: author.info.id, partId: `p-${callId}`, callId },
        authoredKey: { messageOrdinal, messageCreatedAt: author.info.time.created, messageId: author.info.id,
            partIndex, partId: `p-${callId}`, callId },
    }
}

export function addRevision(state: SessionState, targetCallId: string, revision: any): void {
    const stream = state.outputAuthority.outputs.revisions[targetCallId]
    if (stream) stream.revisions.push(revision)
    else state.outputAuthority.outputs.revisions[targetCallId] = { renderFrom: 0, revisions: [revision] }
}

/** A live session state with its policy, as enrollment would leave it. */
export function liveState(sid: string, registry?: OrdinaryCounterRegistry): SessionState {
    const state = createSessionState(registry)
    state.sessionId = sid
    state.agentName = "test-agent"
    return asEnrolled(state)
}

/** The process-local policy and limits a resumed process re-derives (enrollment + system hook). */
export function asEnrolled(state: SessionState): SessionState {
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    state.resolvedMode = "optimize"
    ensureEnrolledContextAwarenessPolicy(state, config.contextAwareness, () => {})
    return state
}

/** The relation the next accounting step will classify, from the real (pure) observer. */
export function relationOf(state: SessionState, messages: WithParts[]) {
    const selected = selectProviderReading(messages)
    assert.ok(selected, "premise: a tokenized reading is selectable")
    return observeReadingCurrency(state, messages, selected)
}

/** A client whose `session.prompt` records the ignored lines a command sends. */
export function promptClient(raw: () => WithParts[]) {
    const prompts: string[] = []
    return {
        prompts,
        session: {
            messages: async () => ({ data: raw() }),
            prompt: async (request: any) => { prompts.push(request?.body?.parts?.[0]?.text ?? "") },
            get: async () => ({ data: {} }),
        },
        tui: { showToast: async () => {} },
    } as any
}

/** `/icm sweep` through the real handler; returns the ignored lines it sent. */
export async function runSweep(state: SessionState, logger: any, raw: WithParts[], args: string[] = []) {
    const client = promptClient(() => raw)
    await handleSweepCommand({ client, state, config, logger, sessionId: state.sessionId!, messages: raw, args,
        workingDirectory: "" })
    return client.prompts as string[]
}

/** Record a forward `chat.params` observation through the real hook. */
export function observe(state: SessionState, messageId: string, model = A) {
    return createReadingProvenanceHandler(new Map([[state.sessionId!, state]]))({
        sessionID: state.sessionId!, assistantMessageID: messageId,
        model: { providerID: model.providerId, id: model.modelId, api: { id: model.apiModelId } },
    }, {})
}

/** Accept `messages`' newest reading through ordinary accounting (binds it). */
export function accept(state: SessionState, logger: any, messages: WithParts[]) {
    return updateContextUsage(state, config, logger, messages, new Set(), false)
}

/** Save `state`, then restore its sidecar into a FRESH state over `restoreRaw`. */
export async function saveAndRestore(state: SessionState, logger: any, saveRaw: WithParts[], restoreRaw = saveRaw) {
    assert.equal(await saveSessionState(state, logger, saveRaw), true, "premise: the sidecar saved")
    // The same process-wide counter registry, but nothing else from the old process.
    const fresh = createSessionState(state.ordinaryCounters)
    fresh.sessionId = state.sessionId
    const envelope = await restoreFromPersistence(fresh, fresh.sessionId!, logger, restoreRaw)
    assert.ok(envelope, "premise: a saved state was restored")
    assert.equal(fresh.persistedStateUnreadable, null)
    return fresh
}

export const revisionCount = (s: SessionState): number => Object.keys(s.outputAuthority.outputs.revisions).length

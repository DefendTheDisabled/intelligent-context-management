import assert from "node:assert/strict"
import type { LLMRequest, Message } from "@opencode/ai/effect"
import { SESSION } from "../.c0/packages/core/test/acf/context/suite"
import { harness, id, row, initialRows, usage, model as defaultModel } from "./host-v2-services-fixture"
import { readPolicyView } from "../lib/host/v2/policy-view"
import { authoredAt } from "../lib/host/v2/records/read"
import { activeOrdinaryCounter } from "../lib/state/ordinary-accounting"
import { stageOperation } from "../lib/state/staged-queue"
import { createPolicyEventWriter } from "../lib/host/v2/policy-event"
import type { SessionState } from "../lib/state/types"
import type { PluginConfig } from "../lib/config"
import type { View, OwnerHooks } from "../lib/host/v2/owner-contract"
import type { FloorReceipt } from "../lib/host/v2/floor"
import { decodeAccountingDelta, type AccountingDelta } from "../lib/host/v2/accounting-facts"
import { renderResetMethodBlock } from "../lib/messages/reset-carrier"

/** Text/tool-only input adapter for these Core component fixtures, not a host
 * converter. Actual accounting/floor/receipt adoption/phase/render execute. Reset
 * elevation is an explicit precondition: CLI/first-presentation is tested elsewhere. */
export async function nativeResetFloor(inputLimit: number, inputs: { reset?: boolean; managementThreshold?: number; initialTotal?: number; excludeReads?: boolean;
    resetCallID?: string; stageQueue?: boolean; delivery?: "allow" | "refuse" } = {}): Promise<{
    state: SessionState; config: PluginConfig; projection: Awaited<ReturnType<OwnerHooks["project"]>>;
    records: View["records"]; text: string; receipt: FloorReceipt | undefined; logs: string[];
    appliedDelta: AccountingDelta | null | undefined
    writes: { key: string; text: string }[]; ordinary: string
}> {
    const rows = initialRows()
    const tokens = inputs.initialTotal === undefined ? usage() : { ...usage(), input: inputs.initialTotal - 1 }
    if (inputs.initialTotal !== undefined) (rows.at(-1)!.message as any).tokens = tokens
    // A token-profile route is material to this geometry. The generic test model
    // can use byte-length fallback, whose raw relief is not token relief.
    const model = { providerID: "openai", id: "gpt-6.1-sol" } as typeof defaultModel
    ;(rows[1].message as any).content.push({ type: "tool", id: "call_spare", name: "read",
        state: { status: "completed", input: { path: "spare.txt" }, content: [{ type: "text", text: "spare evidence ".repeat(1000) }] },
        time: { created: 200, completed: 201 } })
    const writes: { key: string; text: string }[] = []
    const h = await harness((config) => {
        config.contextAwareness.thresholds = { advisory: 0, managementPhase: inputs.managementThreshold ?? 99, critical: 0 }
        config.contextAwareness.overflowProtection.safetyMargin = 2000
        config.contextAwareness.overflowProtection.operationalRoom = 1000
        if (inputs.excludeReads) config.contextAwareness.overflowProtection.excludedTools = ["read"]
    }, { rows, model, produceReadingAfterEnrollment: true, delivery: inputs.delivery,
        synthetic: async (input) => {
            writes.push({ key: input.metadata.stored_notice.key, text: input.text })
            return { id: id(`floor_notice_${writes.length}`), kind: "waiting" }
        }, budgets: { floor: 2000, preRender: 2000, project: 2000, prepared: 2000 } })
    const shown = async () => {
        const messages: Message[] = [], sources = new Map<Message, { row: any; item?: number }>()
        for (const source of await h.context.bodies(SESSION, undefined, { presented: true, boundary: model })) {
            if (source.type === "assistant") {
                const content: any[] = [], tools: any[] = []
                for (const [item, part] of source.content.entries()) {
                    if (part.type === "tool") {
                        content.push({ type: "tool-call", id: part.id, name: part.name, input: part.state.input })
                        tools.push({ item, part: { type: "tool-result", id: part.id, name: part.name,
                            result: { type: "content", value: "content" in part.state ? part.state.content : [] } } })
                    } else if (part.type === "text") content.push({ type: "text", text: part.text })
                }
                if (!content.length) continue
                const message: Message = { id: source.id, role: "assistant", content }
                messages.push(message); sources.set(message, { row: source.id })
                for (const tool of tools) {
                    const message: Message = { role: "tool", content: [tool.part] }
                    messages.push(message); sources.set(message, { row: source.id, item: tool.item })
                }
            } else if ("text" in source && typeof source.text === "string") {
                const message: Message = { id: source.id, role: "user", content: [{ type: "text", text: source.text }] }
                messages.push(message); sources.set(message, { row: source.id })
            }
        }
        return { messages, sources }
    }
    try {
        // Publish an explicit usage input through Core's actual bound-reading producer.
        // The shared harness's default remains 10K for its original 19 assertions.
        if (inputs.initialTotal !== undefined)
            h.core.drive.reading({ assistantMessageID: id("reading"), tokens })
        const reading = inputs.initialTotal === undefined ? h.reading :
            (await h.context.readings(SESSION, {})).find((value) => value.assistantMessageID === id("reading"))!
        await h.prepare(reading)
        await h.driver.context(h.event("reset-warm"))
        const stageParts: any[] = inputs.stageQueue === false ? [] : [{ type: "tool", id: "call_stage", name: "prune",
            state: { status: "completed", input: { ids: ["body"] }, content: [{ type: "text", text: "queued" }] },
            time: { created: 400, completed: 401 } }]
        if (inputs.resetCallID) stageParts.push({ type: "tool", id: inputs.resetCallID, name: "shell",
            state: { status: "completed", input: { command: "icm-cmd reset" }, content: [{ type: "text",
                text: `reset carrier padding ${"reset carrier padding ".repeat(1800)}\n${renderResetMethodBlock()}` }] },
            time: { created: 400, completed: 401 } })
        const stageSeq = h.core.drive.snapshot().clock + 1
        h.core.drive.append(row(stageSeq, "stage", "assistant", { model, content: stageParts }))
        h.core.drive.append(row(h.core.drive.snapshot().clock + 1, "reset-next", "assistant", { model, content: [], time: { created: 500 } }))
        const entry = h.owner.sessions.get(SESSION)!, state = entry.policy!
        state.contextAwareness.managementPhaseActive = true
        state.contextAwareness.activated = true
        state.managementPhaseActiveLastStep = true
        state.contextAwareness.managementPhaseShown = true
        state.resetActive = inputs.reset ?? true
        state.phaseReason = state.resetActive ? "in-session-reset" : "capacity-threshold"
        if (inputs.resetCallID) {
            // Explicit prior-reset component input, like the elevation above. Command authority
            // is separately driven by nativeResetScene; no fabricated Core acceptance here.
            state.allPromoted = true
            state.resetCarrier = { invoker: { kind: "tool-call", messageId: id("stage"),
                partId: `${id("stage")}#${stageParts.length - 1}`, callId: inputs.resetCallID },
                appended: true, presentationPending: true, retargetedPhase: null }
        }
        // These are pre-existing phase preconditions, as after an earlier command,
        // not a first activation racing THIS request. Publish them through the real
        // event writer before its preparation (never hand-edit the saved slot).
        assert.equal(await createPolicyEventWriter(h.context, h.logger, {
            getSlot: (id) => h.owner.sessions.get(id), active: () => true,
        })(SESSION, entry), true)
        const view = await readPolicyView(h.context, SESSION, entry, h.config, h.logger)
        const original = view.rawMessages.flatMap((message) => message.parts).find((part) => part.type === "tool" && part.callID === "call_read") as any
        const count = activeOrdinaryCounter(state).count(original.state.output)
        const operation = inputs.stageQueue === false ? undefined : stageOperation(state, { tool: "prune", callIDs: ["call_read"], plannedDelta: count,
            origins: new Map(), authoredKey: authoredAt(view.basis.mapped, stageSeq, "call_stage") }).operation
        if (operation) entry.queueBasis = view.basis
        const current = await h.prepare(reading, {
            context: 1_000_000, input: inputLimit, output: 32000, auto: false, ceiling: inputLimit,
        })
        const before = await shown(), event = { ...h.event("reset-next"), messages: before.messages }
        const originalMessages = JSON.stringify(event.messages)
        await h.driver.context(event)
        assert.equal(JSON.stringify(event.messages), originalMessages, "ordinary capture never rewrites peer messages")
        const ordinary = inputs.delivery === "refuse" ? writes.at(-1)?.text ?? "" : event.tail!.map((message) =>
            message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n")).join("\n")
        const request = { messages: [...event.messages, ...event.tail!], system: event.system, tools: [] } as unknown as LLMRequest
        const projection = await h.driver.hooks.project({ ...current, assistantMessageID: id("reset-next"), attempt: 0,
            request, sources: before.sources })
        const floorCounter = h.services.accounting.request(entry)?.counter?.kind
        assert.ok(floorCounter && floorCounter !== "bytelen", "this token-boundary pair needs a real token counter")
        // The real context callback may publish K8. Core's final floor observes
        // the resulting head, not the revision from before that callback.
        const floorRevision = (await h.context.view(SESSION, { presented: false })).revision
        const outcome = await h.core.drive.floor({ sessionID: SESSION, revision: floorRevision, mode: "prepare",
            tailSeq: stageSeq, projected: projection.figure })
        assert.equal(outcome.floor.accepted, "commit", JSON.stringify({ projection, outcome, details: h.details, logs: h.logs }))
        assert.equal(state.stagedOps[0], operation, "receipt proof, not commit transport alone, settles the queue")
        const accepted = await h.context.view(SESSION, { presented: false, bodies: true })
        const fresh = { ...current, revision: accepted.revision }
        await h.owner.registration.hooks.preRender(fresh)
        assert.equal(state.stagedOps.length, 0, "actual proof/adoption cleared the accepted queue")
        const after = await shown(), repeated = { ...h.event("reset-next"), messages: after.messages }
        const presentedAfter = JSON.stringify(repeated.messages)
        await h.driver.context(repeated)
        assert.equal(JSON.stringify(repeated.messages), presentedAfter, "floor suffix never rewrites peer messages")
        if (inputs.delivery === "refuse") assert.deepEqual(repeated.tail, [], "no request-only overflow/reset carrier")
        const texts = repeated.tail!.map((message) => message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n"))
        return { state, config: h.config, projection, records: accepted.records,
            text: inputs.delivery === "refuse" ? writes.at(-1)?.text ?? "" : texts.at(-1) ?? "", writes, ordinary,
            receipt: h.services.floorFacts(SESSION)?.acceptedReceipts.at(-1), logs: h.logs,
            appliedDelta: decodeAccountingDelta(h.core.drive.snapshot().commits.find((commit) => commit.revision === accepted.revision)?.delta,
                activeOrdinaryCounter(state).profileId) }
    } finally { await h.close() }
}

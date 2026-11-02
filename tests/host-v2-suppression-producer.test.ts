// Current-compiler inquiry, not a cold-factory positive or native-runner proof.
// The population wrapper is the documented A1/C0 population surface used by R79.
// Every ICM record below comes from the retained tools and real compiler/valuer.
import assert from "node:assert/strict"
import { test } from "node:test"
import * as runtime from "../.c0/packages/plugin/src/promise/acf-context"
import { SESSION, facts } from "../.c0/packages/core/test/acf/context/suite"
import { harness, id, model, row, usage } from "./host-v2-services-fixture"
import { establishExactAcceptedReading, establishExactOwningCurrency } from "./ordinary-epoch-fixture"
import { createCompressTool } from "../lib/tools/compress"
import { createExecuteTool } from "../lib/tools/execute"
import type { ManageToolContext } from "../lib/tools/types"
import { V1_HOST_BINDING, V2_HOST_BINDING, setHostToolBinding } from "../lib/host/tool-binding"
import { readPolicyView } from "../lib/host/v2/policy-view"
import { policyRecords, readPolicyRecordGraph, readRecordHistory } from "../lib/host/v2/records/read"
import { CoreRecordReadRefusal } from "../lib/host/v2/records/errors"
import { mapRows, type StoredRow } from "../lib/host/v2/evidence"
import { createIcmV2RestoreSelection } from "../lib/host/v2/cold-selection"
import type { ContextDomain } from "../lib/host/v2/owner-contract"
import { deriveCurrentCompressionSnapshot } from "../lib/state/current-compression"

test("compiler summary-hide/control-anchor: population alone keeps the hide; retiring it fails historical certification", async (t) => {
    setHostToolBinding(V2_HOST_BINDING)
    const h = await harness(undefined, { rows: [
        row(0, "goal", "user", { text: "Consolidate the established findings." }),
        row(1, "checkpoint", "compaction", { status: "completed", reason: "manual",
            summary: "Earlier findings and their rationale. ".repeat(100) }),
        row(2, "control", "system", { text: "A stored control row, not an ICM policy message." }),
        row(3, "body", "assistant", { content: [{ type: "text", text: "Later removable evidence. ".repeat(100) }] }),
        row(4, "reading", "assistant", { content: [{ type: "text", text: "Ready to consolidate." }], tokens: usage() }),
    ] })
    try {
        await h.prepare()
        const args = { topic: "findings", content: { startId: "msg0001", endId: "msg0002",
            summary: "The earlier and later findings establish the conclusion and retain its rationale." } }
        const tool = (callID: string, name: string, input: object, running = false) => ({
            type: "tool", id: callID, name,
            state: running ? { status: "running", input, metadata: {} } :
                { status: "completed", input, content: [{ type: "text", text: "Staged." }] },
            time: running ? { created: 600 } : { created: 500, completed: 501 },
        })
        h.core.drive.append(row(5, "stage", "assistant", { content: [tool("call_compress", "compress", args)] }))
        h.core.drive.append(row(6, "execute", "assistant", { time: { created: 600 },
            content: [tool("call_execute", "execute-management", {}, true)] }))
        h.core.drive.append(row(7, "tail", "user", { text: "Keep working after this application." }))
        await h.prepare()
        const slot = h.owner.sessions.get(SESSION)!
        const policy = h.services.getState(SESSION)
        const before = await readPolicyView(h.context, SESSION, slot, h.config, h.logger)
        assert.equal(policy.messageRefs.byRawId.get(id("checkpoint")), args.content.startId)
        assert.equal(policy.messageRefs.byRawId.get(id("body")), args.content.endId)
        assert.equal(before.basis.mapped.messages.some((message) => message.info.id === id("control")), false)
        const identity = { providerId: model.providerID, modelId: model.id, apiModelId: model.id }
        await establishExactOwningCurrency(policy, [id("stage"), id("execute")], identity)
        establishExactAcceptedReading(policy, before.rawMessages.find((message) => message.info.id === id("reading"))!, identity)
        policy.contextAwareness.managementPhaseActive = true
        const forbidden = async (): Promise<never> => { throw new Error("Unexpected native/model/notification call") }
        const context: ManageToolContext = { config: h.config, logger: h.logger, workingDirectory: "",
            getState: h.services.getState,
            client: { session: { messages: forbidden }, tui: { showToast: forbidden } } as any,
            ...h.services.toolBridge }
        const invocation = (messageID: string, callID: string) => ({ sessionID: SESSION, messageID, callID,
            agent: "build", abort: new AbortController().signal, metadata() {}, ask: forbidden } as any)
        await assert.doesNotReject(() => createCompressTool(context).execute(args, invocation(id("stage"), "call_compress")))
        assert.equal(policy.stagedOps.length, 1, "the real tool must accept ordinary removable content, without an all-kept waiver")
        const writesBefore = h.commits.length
        await assert.doesNotReject(() => createExecuteTool(context).execute({}, invocation(id("execute"), "call_execute")))
        assert.equal(policy.stagedOps.length, 0)
        const batch = h.commits.slice(writesBefore).find((input) => input.records.some((record) => record.kind === "carrier"))
        assert.ok(batch, "the retained execute must commit the actual compiler's records")
        const carrier = batch.records.find((record) => record.kind === "carrier")!
        assert.equal(carrier.kind, "carrier")
        assert.equal(carrier.anchor, id("control"), "the current compiler really uses the next settled unmapped raw row")
        assert.equal((carrier.meta as any).kind, "exact-compress", "no fabricated legacy carrier")
        assert.equal((carrier.meta as any).blockId, 1)
        assert.deepEqual((carrier.meta as any).direct, [[1, 1], [3, 3]], "the real direct selection includes the summary and ordinary removable evidence, not the control")
        const hide = batch.records.find((record) => record.kind === "replace" && record.field === "text" &&
            record.target.messageID === id("checkpoint"))!
        assert.ok(hide)
        assert.equal((hide as any).unit, carrier.id)
        assert.ok(batch.records.some((record) => record.kind === "omit"), "ordinary removable evidence must also be encoded")

        // A1's documented population override, paired with C0's public drive.present.
        // This is not a model-native cut, a raw-row deletion, or an import fact.
        const population = { lo: 2, hi: Number.MAX_SAFE_INTEGER }
        const core: ContextDomain = { ...h.context, view: async (session, options) => ({
            ...(await h.context.view(session, options)),
            ...(options.boundary === undefined ? {} : { population: { boundary: population.lo, skipped: [] } }),
        }) }
        const shown = h.core.drive.present({ population })
        assert.equal(shown.rows.some((item) => item.message.id === id("checkpoint")), false)
        assert.equal(shown.rows.some((item) => item.message.id === id("control")), true)
        assert.ok(shown.rows.some((item) => item.message.id === `ctx_${carrier.id}`), "Core presents the compiler's carrier")
        const view = await core.view(SESSION, { presented: false, bodies: true, boundary: model })
        const selected = policyRecords(view, runtime)
        const storedCarrier = view.records.find((entry) => entry.id === carrier.id)!
        const storedHide = view.records.find((entry) => entry.id === hide.id)!
        const lineage = runtime.lineage(view.records, population)
        assert.equal(lineage.get(carrier.id), true)
        assert.equal(storedCarrier.anchorSeq, 2)
        assert.equal(storedHide.anchorSeq, 2, "the hide inherits the carrier's stored physical anchor seq")
        assert.equal(runtime.applies(storedHide, population, lineage), true,
            "an excluded target row does not make its linked summary-hide record inapplicable")
        assert.ok(selected.some((entry) => entry.id === carrier.id))
        assert.ok(selected.some((entry) => entry.id === hide.id))
        const mapped = mapRows(SESSION, await core.bodies(SESSION, undefined, { presented: false }) as unknown as StoredRow[], view.rows)
        assert.equal(mapped.messages.some((message) => message.info.id === carrier.anchor), false)
        assert.ok(mapped.messages.some((message) => message.info.id === id("checkpoint")), "the historical raw summary remains mapped")
        assert.doesNotThrow(() => readRecordHistory(view, mapped, slot.ownerState.blockLabelHighWater))
        const reconstructed = readPolicyRecordGraph(view, mapped, slot.ownerState.blockLabelHighWater, selected)
        assert.equal(reconstructed.graph.records.length, 1)
        assert.equal(reconstructed.graph.records[0].kind, "exact-compress", "population-only exclusion cannot force the proposed legacy fallback")
        assert.equal((reconstructed.graph.records[0] as any).anchorMessageId, id("checkpoint"))
        await assert.doesNotReject(() => readPolicyView(core, SESSION, slot, h.config, h.logger, model))
        assert.deepEqual(policy.pendingUnrenderableBlockIds, [], "this is a negative reachability result, not the required positive")

        const config = structuredClone(h.config)
        config.tools.settings.appliedCallPlaceholders = true
        const cold = createIcmV2RestoreSelection({ context: core, config, logger: h.logger,
            ordinaryCounters: h.ordinaryCounters, getSlot: () => undefined })
        try {
            const f = facts(view.revision)
            const writeCount = h.commits.length
            await assert.doesNotReject(() => cold.prepare(f))
            assert.deepEqual([...cold.select(SESSION, { kind: "preparation", facts: f }).suppressed], [])
            assert.equal(h.commits.length, writeCount, "entry-free selection must not write K8 or records")

            // Public owner retirement is member-scoped here (not content-change unit retirement).
            // It can remove the hide alone, but that is NOT a positive: historical decoding
            // then rejects the exact record before cold selection can render a legacy projection.
            const retired = await core.commit(SESSION, { base: view.revision, author: { kind: "preparation" },
                records: [], retire: [hide.id] })
            assert.equal(retired.ok, true)
            const after = await core.view(SESSION, { presented: false, bodies: true, boundary: model })
            assert.ok(after.records.find((entry) => entry.id === hide.id)?.retired)
            assert.equal(after.records.find((entry) => entry.id === carrier.id)?.retired, undefined)
            assert.ok(policyRecords(after, runtime).some((entry) => entry.id === carrier.id))
            assert.equal(policyRecords(after, runtime).some((entry) => entry.id === hide.id), false)
            const projected = readPolicyRecordGraph(after, mapped, slot.ownerState.blockLabelHighWater, policyRecords(after, runtime))
            assert.equal(projected.graph.records.length, 1)
            assert.equal(projected.graph.records[0].kind, "legacy-compress")
            assert.equal((projected.graph.records[0] as any).anchorMessageId, id("control"))
            assert.deepEqual([...deriveCurrentCompressionSnapshot({ outputAuthority: projected.graph }, mapped.messages).suppressedBlockIds],
                [(carrier.meta as { blockId: number }).blockId],
                "the actual policy-only renderer suppresses the block, but cannot establish the factory's historical prerequisite")
            cold.invalidate(SESSION)
            await assert.rejects(() => cold.prepare(facts(after.revision)), (error: unknown) =>
                error instanceof CoreRecordReadRefusal &&
                String(error.detail).includes("removable message msg_checkpoint is missing from omittedMessageIds"),
            "retiring the directly selected summary hide fails historical certification, not successful nonempty suppression")
        } finally { cold.dispose() }
        t.diagnostic("Population-only: selected carrier + selected summary hide => exact graph, empty suppression. Hide-only owner retirement: legacy policy projection + real kernel suppression, but cold historical refusal; not a factory positive.")
    } finally { await h.close(); setHostToolBinding(V1_HOST_BINDING) }
})

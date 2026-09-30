import { it } from "node:test"
import assert from "node:assert/strict"
import crypto from "node:crypto"
import { syncBuiltinESMExports } from "node:module"
import { createTestSessionState as createSessionState } from "./ordinary-epoch-fixture.js"
import { computeOrderedPartIdsFingerprint } from "../lib/state/fingerprints.js"
import { buildManagementActiveView } from "../lib/messages/target-classification.js"
import { applyManagement } from "../lib/messages/apply-management.js"
import { applyOverflowProtection } from "../lib/messages/overflow-protection.js"
import { handlePromote } from "../lib/commands/promote.js"
import { createCompressTool } from "../lib/tools/compress.js"
import { defaultConfig } from "../lib/config.js"
import type { WithParts } from "../lib/state/types.js"
import { withLegacyProtection } from "./legacy-protection-fixture.js"

const logger: any = { debug() {}, info() {}, warn() {}, error() {} }
logger.forSession = () => logger
function fixture(size = 20) {
    const state = createSessionState()
    const messages = [{ info: { id: "parent", role: "assistant", time: { created: 1 } }, parts: Array.from({ length: size }, (_, i) => ({
        id: `part-${i}`, type: "tool", callID: `call-${String(i).padStart(6, "0")}`, tool: "read", state: { status: "completed", input: {}, output: "RAW", title: "read", metadata: {}, time: { start: 0, end: 1 } },
    })) }, { info: { id: "boundary", role: "assistant", time: { created: 2 } }, parts: [{ id: "prefix", type: "text", text: "prefix" }, { id: "tail", type: "text", text: "tail" }] }] as unknown as WithParts[]
    const commit = { kind: "request-tail" as const, messageId: "boundary", tailPartId: "tail", tailPartIndex: 1, messageCreatedAt: 2, orderedPartIdsFingerprint: computeOrderedPartIdsFingerprint(["prefix", "tail"]) }
    for (const [i, part] of messages[0].parts.entries()) {
        if (part.type !== "tool") continue
        state.outputAuthority.outputs.revisions[part.callID] = { renderFrom: 0, revisions: [{ source: "extract-distill", representation: { kind: "extract-distill", text: `BODY-${i}` }, commit: { ...commit }, authoredKey: { messageId: "parent", messageOrdinal: 0, messageCreatedAt: 1, partIndex: i, partId: part.id, callId: part.callID } }] }
        state.toolParameters.set(part.callID, { tool: "read", parameters: {}, status: "completed", step: 0, tokenCount: 20 })
    }
    return { state, messages, calls: Object.keys(state.outputAuthority.outputs.revisions) }
}
async function countHashes(action: () => unknown | Promise<unknown>): Promise<number> {
    const original = crypto.createHash
    let count = 0
    crypto.createHash = ((...args: Parameters<typeof crypto.createHash>) => { count++; return original(...args) }) as typeof crypto.createHash
    try { syncBuiltinESMExports(); await action() }
    finally { crypto.createHash = original; syncBuiltinESMExports() }
    return count
}

it("production management view builds one raw index and hashes one shared prefix, fresh on the next invocation", async () => {
    const { state, messages, calls } = fixture()
    let indexedReads = 0
    const raw = new Proxy(messages, { get(target, key, receiver) { if (typeof key === "string" && /^\d+$/.test(key)) indexedReads++; return Reflect.get(target, key, receiver) } })
    assert.equal(await countHashes(() => {
        const view = buildManagementActiveView(state, raw, calls)
        assert.equal(view.size, 20)
        for (const active of view.values()) assert.equal(active.kind, "journal-body")
    }), 1)
    assert.equal(indexedReads, messages.length, "one array-to-index traversal, not one per target")
    messages[1].parts[0].id = "changed-prefix"
    assert.equal(await countHashes(() => {
        const next = buildManagementActiveView(state, messages, calls)
        for (const active of next.values()) assert.equal(active.kind, "raw-terminal")
    }), 1, "new invocation rehashes changed raw, not a cross-request memo")
})

it("actual whole-message promotion shares one body view across every part", async () => {
    const { state, messages, calls } = fixture()
    state.contextAwareness.managementPhaseActive = true
    state.messageRefs.byRef.set("msg0001", "parent")
    state.messageRefs.byRawId.set("parent", "msg0001")
    const config = withLegacyProtection(structuredClone(defaultConfig))
    config.stepProtection.enabled = false
    config.contextAwareness.stepProtection = 0
    const hashes = await countHashes(async () => {
        const result = await handlePromote({ client: {}, state, config, logger, sessionId: "synthetic", messages, args: ["msg0001"] })
        assert.equal(result.success, true, result.message)
        assert.equal(state.promotedCallIds.size, calls.length)
    })
    assert.equal(hashes, 1, "inner compound promotion must not rebuild or rehash the same view")
})

it("overflow uses the render snapshot's original raw and shared prefix memo, independently of withholding", async () => {
    const { state, messages, calls } = fixture()
    state.overflowWithheldCallIds.add(calls[0])
    state.overflowWithheldOutputs.set(calls[0], { tool: "read", tokenCount: 10, family: "read", recovery: "rerun", tier: 1 } as any)
    // Gate C re-audit R4 — a SECOND withheld target that nothing has managed. The fixture gives
    // every call an extract-distill revision, so without this the settlement rule below could be
    // "always clear" and this test could not tell. Dropping the revision makes calls[2] materialize
    // `raw-terminal`, i.e. genuinely still overflow-recoverable, so its withholding must SURVIVE.
    delete state.outputAuthority.outputs.revisions[calls[2]]
    state.overflowWithheldCallIds.add(calls[2])
    state.overflowWithheldOutputs.set(calls[2], { tool: "read", tokenCount: 10, family: "read", recovery: "rerun", tier: 1 } as any)
    const config = withLegacyProtection(structuredClone(defaultConfig))
    const raw = [...messages]
    assert.equal(await countHashes(() => {
        const snapshot = applyManagement(state, logger, config, messages)
        // R4 — obsolete withholding is now settled BEFORE the table the projection renders from is
        // built, so a withheld-AND-managed occurrence presents its managed form here rather than
        // `external-bodyless{overflow-withheld}`. Under the old ordering it read `external-bodyless`,
        // mapped to `leave-for-presentation`, and the host RAW body went to the provider for one
        // request while the reapply walk cleared the record without rendering anything. Retirement
        // was always the intended outcome (see the assertion below, which predates the fix); only
        // its timing moved, and the timing was the defect.
        assert.equal(snapshot.activeTable.get(calls[0])?.kind, "journal-body")
        // The discriminator: nothing managed calls[2], so withholding is still owed and honored.
        assert.equal(snapshot.activeTable.get(calls[2])?.kind, "external-bodyless")
        const independent = snapshot.resolveUnwithheldActive()
        assert.equal(independent.get(calls[0])?.kind, "journal-body")
        assert.equal(independent.get(calls[2])?.kind, "raw-terminal")
        assert.strictEqual(snapshot.resolveUnwithheldActive(), independent)
        let resolved = 0
        applyOverflowProtection(state, logger, config, messages, snapshot.view.omittedMessageIds, undefined, () => { resolved++; return snapshot.resolveUnwithheldActive() })
        assert.equal(resolved, 1, "real withheld reapply resolves the supplied authority")
        assert.equal(state.overflowWithheldCallIds.has(calls[0]), false, "managed body retires withholding")
        assert.equal(state.overflowWithheldCallIds.has(calls[2]), true, "an unmanaged withheld output stays withheld")
        assert.equal((raw[0].parts[1] as any).state.output, "RAW")
        assert.equal((messages[0].parts[1] as any).state.output.includes("BODY-1"), true)
        state.outputAuthority = structuredClone(state.outputAuthority)
        assert.throws(() => snapshot.resolveUnwithheldActive(), /authority changed/)
        state.outputAuthority.outputs.revisions = {}
        const fresh = applyManagement(state, logger, config, [...raw])
        assert.equal(fresh.resolveUnwithheldActive().get(calls[1])?.kind, "raw-terminal")
    }), 1, "withholding-independent rematerialization shares raw/prefix work; new graph uses a fresh snapshot")
})

it("actual compress stage tool-identity reads scale linearly rather than rescanning each target", async (t) => {
    async function stage(size: number) {
        const { state, messages, calls } = fixture(size)
        state.sessionId = "synthetic"
        state.outputAuthority.outputs.revisions = {}
        state.contextAwareness.managementPhaseActive = true
        state.contextAwareness.lastTokenCount = 10000
        state.contextAwareness.usableCapacity = 20000
        state.modelContextLimit = 20000
        state.messageRefs.byRef.set("msg0001", "parent")
        state.messageRefs.byRawId.set("parent", "msg0001")
        state.messageRefs.nextRef = 2
        for (const call of calls) state.manageableIdMap.set(`msg0001-${call}`, call)
        let reads = 0
        const sites: Record<string, number> = {}
        for (const part of messages[0].parts) {
            if (part.type !== "tool") continue
            const value = part.callID
            Object.defineProperty(part, "callID", { enumerable: true, get() { reads++; const site = new Error().stack?.split("\n")[2] ?? "unknown"; sites[site] = (sites[site] ?? 0) + 1; return value } })
        }
        const config = withLegacyProtection(structuredClone(defaultConfig))
        config.stepProtection.enabled = false
        config.contextAwareness.stepProtection = 0
        config.protectedUserMessages = false
        const tool = createCompressTool({ client: { session: { messages: async () => ({ data: messages }) } }, config, logger, workingDirectory: "", getState: () => state } as any)
        await tool.execute({ topic: "cost witness", content: { startId: "msg0001", endId: "msg0001", summary: "summary" } }, { sessionID: "synthetic", messageID: "", ask: async () => {} } as any)
        assert.equal(state.stagedOps.length, 1, "real compress staged rather than returning early")
        const staged = state.stagedOps[0]
        assert.equal(staged.tool, "compress")
        if (staged.tool === "compress") assert.equal(staged.manageableToolIds.length, size, "measured target population is actually staged")
        return { reads, sites }
    }
    const small = await stage(10), large = await stage(40)
    t.diagnostic(`tool identity reads: 10 targets=${small.reads}; 40 targets=${large.reads}`)
    assert.ok(small.reads > 0, "instrument observes production identity reads")
    assert.ok(large.reads <= small.reads * 4.2, JSON.stringify({ small, large }))
})

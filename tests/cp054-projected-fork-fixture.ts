import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { projectForkedOutputAuthorityCandidateGraph } from "../lib/state/output-authority-graph-fork.js"
import { saveSessionState } from "../lib/state/persistence.js"
import { createSessionState, restoreFromPersistence } from "../lib/state/state.js"
import type { PluginConfig } from "../lib/config.js"
import type { Logger } from "../lib/logger.js"
import type { SessionState, WithParts } from "../lib/state/types.js"

/** Pure graph projection plus the ordinary serializer/loader. No fork event, custody writer,
 * reduced-carry fallback, warnings, reading transfer or Core lifecycle claim is made here.
 * Native fork/copy witnesses belong to host-v2-lineage-differential and host-v2-compaction. */
export async function projectGraphAndCold(
    f: { state: SessionState; config: PluginConfig; logger: Logger },
    raw: WithParts[],
) {
    assert.equal(process.env.ICM_TEST_XDG_ISOLATED, "1")
    assert.deepEqual(f.state.manage.regionRevisions, {}, "graph fixture does not project async regions")
    const source = structuredClone(f.state.outputAuthority)
    const targetSessionID = `${f.state.sessionId}-child-${randomUUID()}`
    const childRaw = structuredClone(raw)
    const messageIDMap: Record<string, string> = {}, partIDMap: Record<string, string> = {}
    for (const message of childRaw) {
        messageIDMap[message.info.id] = `child-${message.info.id}`
        message.info.id = messageIDMap[message.info.id]
        for (const part of message.parts) {
            partIDMap[part.id] = `child-${part.id}`
            part.id = partIDMap[part.id]
        }
    }
    const projected = projectForkedOutputAuthorityCandidateGraph(source, raw, {
        sourceSessionID: f.state.sessionId!, targetSessionID, messageIDMap, partIDMap,
        copiedCallIDs: raw.flatMap((message) => message.parts.flatMap((part) => part.type === "tool" ? [part.callID] : [])),
    }, childRaw)
    assert.equal(projected.installable, false, "the graph projector is not a host publisher")
    assert.deepEqual(f.state.outputAuthority, source, "projection never mutates source authority")
    const written = createSessionState(f.state.ordinaryCounters)
    written.sessionId = targetSessionID
    written.outputAuthority = projected.graph
    assert.ok(await saveSessionState(written, f.logger, childRaw), "ordinary graph serialization succeeds")
    const state = createSessionState(f.state.ordinaryCounters)
    state.sessionId = targetSessionID
    assert.ok(await restoreFromPersistence(state, targetSessionID, f.logger, childRaw))
    assert.equal(state.persistedStateUnreadable, null)
    assert.deepEqual(state.outputAuthority, projected.graph, "cold loader preserves the projected graph")
    return { state, config: f.config, logger: f.logger, raw: childRaw, qualification: "pure-graph-and-cold" as const }
}

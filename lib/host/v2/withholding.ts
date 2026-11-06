import { createHash, randomUUID } from "node:crypto"
import type { PluginConfig } from "../../config"
import type { Logger } from "../../logger"
import type { SessionState, OverflowWithheldRegionEntry } from "../../state/types"
import { cloneStateForValuation } from "../../tools/projection-queue-valuation"
import { applyManagement } from "../../messages/apply-management"
import { asyncRegionKey, classifyAsyncCallbacks } from "../../messages/async-task-return"
import { candidateOverflowRecoverable } from "../../state/output-authority-candidate-render"
import { isNativelyCompacted } from "../../shared-utils"
import { buildOverflowRegionReplacementNotice } from "../../messages/overflow-protection"
import type { PolicyBasis } from "./policy-view"
import type { FinishedGraph } from "./records/compile"
import type { CoreRecord, CoreView } from "./records/types"
import { RecordMeta } from "./records/meta"

type Entry = CoreView["records"][number]
type Replacement = Extract<CoreRecord, { kind: "replace" }>
export interface WithholdingPlan {
    readonly retire: readonly string[]
    /** A valid fork carries withholding, but its recovery notice names the child. */
    readonly records: readonly CoreRecord[]
    /** Only these removals depend on mutable cross-row raw correlation. */
    readonly rawRetire?: readonly string[]
}
export type WithholdingPublicationFence = (id: import("./owner-contract").PreRenderFacts["sessionID"],
    basis: PolicyBasis, finished: FinishedGraph) => (() => Promise<unknown>) | undefined
export const withholdingKey = (record: Replacement): string => JSON.stringify([
    record.target.messageID, record.target.callID ?? record.target.ordinal ?? null, record.field,
])
export const liveWithholding = (entry: Entry): boolean => !entry.retired && !entry.masked &&
    (entry.meta as { kind?: unknown } | undefined)?.kind === "withholding" &&
    entry.record?.kind === "replace" && entry.record.recoverable === true

/** Immutable creation provenance, not a current address or an authentication seal.
 * Core remaps typed targets, never opaque notice text or this digest. */
export function withholdingLocatorDigest(entry: OverflowWithheldRegionEntry): string {
    return createHash("sha256").update(JSON.stringify([entry.parentSessionId, entry.parentMessageId,
        entry.partId, entry.region, entry.childSessionId])).digest("hex")
}

/** Decode only the exact product our existing notice producer writes. No current
 * classification supplies any of these original recovery fields. */
export function storedWithholdingRegion(entry: Pick<Entry, "record" | "meta">, sessionID: string, fork: CoreView["fork"]):
    { current: OverflowWithheldRegionEntry; original: OverflowWithheldRegionEntry; notice: string } | undefined {
    const record = entry.record, parsed = RecordMeta.safeParse(entry.meta)
    if (record?.kind !== "replace" || record.field !== "text" || !parsed.success || parsed.data.withheldTokens === undefined) return
    const found = /\nThe subagent call (completed|failed); the exact callback(?: error)? body remains saved in parent session ([^\n]+)\.\nCallback: message ([^\n]+) · part ([^\n]+) · Withheld: [^\n]+\nTask transcript: ([^\n]+) \(when available\)\n/.exec(record.value)
    if (!found) return
    const original: OverflowWithheldRegionEntry = { parentSessionId: found[2], parentMessageId: found[3],
        partId: found[4], region: found[1] === "failed" ? "task_error" : "task_result",
        childSessionId: found[5], estimatedTokens: parsed.data.withheldTokens }
    const notice = buildOverflowRegionReplacementNotice(original)
    const at = record.value.indexOf(notice)
    if (at < 0 || record.value.indexOf(notice, at + notice.length) >= 0) return
    const digest = withholdingLocatorDigest(original), proof = parsed.data.withholdingLocator
    if (proof !== undefined && proof !== digest) return
    const parent = { parentSessionId: sessionID, parentMessageId: record.target.messageID,
        partId: `${record.target.messageID}#${record.target.ordinal ?? 0}` }
    const same = original.parentSessionId === parent.parentSessionId && original.parentMessageId === parent.parentMessageId && original.partId === parent.partId
    // A same-session disagreement is never "repaired" onto another target. Only
    // Core's copied typed target carries this accepted canonical product through
    // forks, including several before normalization. Older producers have no
    // digest; its optional consistency check above is not remapping authority.
    if (!same && (!fork || original.parentSessionId === sessionID)) return
    return { original, current: { ...original, ...parent }, notice }
}

/** V1's clear policy, over a full invocation-local basis. Presence comes from
 * post-management projection; callback correlation comes from pre-management raw.
 * Merely enumerating siblings never invokes this producer. */
export function planWithholdingRecovery(basis: PolicyBasis, finished: Pick<FinishedGraph, "graph" | "regions">,
    policy: SessionState, config: PluginConfig, logger: Logger): WithholdingPlan {
    const live = basis.view.records.filter(liveWithholding)
    if (!live.length) return { retire: [], records: [] }
    const groups = new Map<string, Entry[]>()
    for (const entry of live) {
        const key = withholdingKey(entry.record as Replacement)
        const group = groups.get(key) ?? []
        group.push(entry); groups.set(key, group)
    }
    const local = cloneStateForValuation(policy)
    local.outputAuthority = structuredClone(finished.graph)
    local.manage.regionRevisions = structuredClone(finished.regions)
    // This probe deliberately asks what survives WITHOUT transport withholding.
    // It does not mutate the accepted overlay or borrow a statistics counterfactual.
    local.overflowWithheldCallIds = new Set(); local.overflowWithheldOutputs = new Map()
    local.overflowWithheldRegionKeys = new Set(); local.overflowWithheldRegions = new Map()
    // S1: `applyManagement` rebuilds this array from its own copies and writes no input row.
    const messages = [...basis.mapped.messages]
    const classifications = classifyAsyncCallbacks(basis.mapped.messages)
    const snapshot = applyManagement(local, logger, { ...config, tools: { ...config.tools,
        settings: { ...config.tools.settings, appliedCallPlaceholders: false } } }, messages)
    const shown = new Map(messages.filter((message) => !isNativelyCompacted(local, message))
        .map((message) => [message.info.id, message]))
    const active = snapshot.resolveUnwithheldActive()
    const retire: string[] = [], records: CoreRecord[] = [], rawRetire: string[] = []
    for (const siblings of groups.values()) {
        const head = siblings.reduce((a, b) => a.createdSeq > b.createdSeq ? a : b)
        const record = head.record as Replacement, parent = shown.get(record.target.messageID)
        const callID = record.field === "tool.output" ? record.target.callID : basis.mapped.shells.get(record.target.messageID)?.callID
        let clear = !parent
        let raw = false
        let rebind: CoreRecord | undefined
        if (parent && callID) {
            const part = parent.parts.find((part) => part.type === "tool" && part.callID === callID)
            const form = active.get(callID)
            clear = !part || part.type !== "tool" || part.state.status !== "completed" || !form || !candidateOverflowRecoverable(form)
            // Same-target tool content/status is Core's target lifetime. The
            // cross-row raw correlation obligation is the callback arm below.
        } else if (parent) {
            const outcome = classifications.get(record.target.messageID)
            const stored = storedWithholdingRegion(head, policy.sessionId!, basis.view.fork)
            const target = stored?.current
            clear = outcome?.kind !== "classified" || !target ||
                target.parentSessionId !== outcome.witness.parentSessionId || target.parentMessageId !== outcome.witness.parentMessageId ||
                target.partId !== outcome.witness.partId || target.region !== outcome.value.regionTag || target.childSessionId !== outcome.witness.childSessionId
            raw = !!target && clear
            if (!clear && target && outcome?.kind === "classified") {
                const key = asyncRegionKey({ kind: "async-task-return-region", ...target, region: outcome.value.regionTag })
                clear = (local.manage.regionRevisions[key]?.length ?? 0) > 0
                if (!clear && stored && stored.notice !== buildOverflowRegionReplacementNotice(target)) {
                    const parentSeq = basis.mapped.rowByID.get(target.parentMessageId)?.seq
                    const launch = snapshot.raw.toolsByCallId.get(outcome.witness.sourceTaskCallId)
                    const launchSeq = launch && basis.mapped.rowByID.get(launch.parentMessageId)?.seq
                    rebind = { ...record, id: `icm_wh_${randomUUID()}`, value: String(record.value).replace(stored.notice, buildOverflowRegionReplacementNotice(target)),
                        meta: { ...RecordMeta.parse(head.meta), withholdingLocator: withholdingLocatorDigest(target),
                            ...(parentSeq === undefined ? {} : { region: { seq: parentSeq, tag: outcome.value.regionTag,
                                ...(launchSeq === undefined ? {} : { launchSeq }) } }) } } as CoreRecord
                    raw = true
                }
            }
        }
        if (clear || rebind) retire.push(...siblings.map((entry) => entry.id))
        if ((clear || rebind) && raw) rawRetire.push(...siblings.map((entry) => entry.id))
        if (rebind) records.push(rebind)
    }
    return { retire, records, ...(rawRetire.length ? { rawRetire } : {}) }
}

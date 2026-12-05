import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { PluginConfig } from "../../config"
import type { Logger } from "../../logger"
import type { WithParts } from "../../state/types"
import { stepChronology } from "../../state/utils"
import { syncToolCache } from "../../state/tool-cache"
import { deriveCurrentCompressionSnapshot } from "../../state/current-compression"
import { applyManagement } from "../../messages/apply-management"
import { buildManagementActiveView } from "../../messages/target-classification"
import { growManageableIdMap } from "../../messages/inject"
import { asyncRegionKey, classifyAsyncCallbacks } from "../../messages/async-task-return"
import { loadIcmV2State, pendingIcmV2Normalizations, observeBlockHighWater, censusBlockId } from "./loaded-state"
import { handoverBoundaryOf, scopeToHandover, scopeHandoverBodies, rejectHandedOver, captureHandoverRefusal, ICM_NOT_MANAGING, tenureChanged } from "./handover"
import { decodeIcmV2State } from "./state"
import { buildToolIdList, generateStableId, stripIcmMessageIdTags } from "../../messages/utils"
import { formatMessageRef } from "../../ref-grammar"
import { isNativelyCompacted, isReplayExcluded, withoutDroppedReasoning } from "../../shared-utils"
import { mapRows, rawFreezeActive, sealRawRows, type StoredRow } from "./evidence"
import { sealMessagesForIndex } from "../../messages/active-representation"
import {
    readRecordHistory,
    readPolicyRecordGraph,
    policyRecords,
    selectWithholdingHeads,
    type DecodedRecordHistory,
    type RecordGraph,
} from "./records/read"
import type { CoreView, RecordCore, CoreRecordView } from "./records/types"
import type { View } from "./owner-contract"
import type { IcmV2SessionState, IcmV2Boundary, IcmV2PreparedPopulation } from "./session-state"
import type { ShellResultSpan } from "./shell-rows"
import { CorePolicyReadOvertaken, CorePreInstallRefusal, CoreRecordReadRefusal } from "./records/errors"
import { loadContextRuntime } from "./capability"
import { applyPolicyHistory } from "./lifecycle"
import { isSummaryCompaction } from "./source"
import { assertIcmReady, IcmV2ReadinessDeclined, type IcmV2Application } from "./state-commit"
import { IcmV2Superseded } from "./superseded"
import { forkRegionCensus } from "./fork-regions"
import { attemptMissed, createMissLedger, missedError, unloadedLeaves, type MissLedger, type RowIndexSeedTicket, type RowSource } from "./row-index"
import { coldDecodeKey, matchColdDecode, type ColdDecodeOffer } from "./cold-decode"
import { isDeepStrictEqual } from "node:util"
import { lifetimeTenureOf } from "./accounting-facts"

const reportedReadRefusals = new Set<string>()

export interface PolicyBasis {
    readonly revision: number
    readonly boundary: IcmV2Boundary
    readonly view: CoreView
    /** Derived from the same raw read, never a stored field or another read. */
    readonly handoverBoundary?: number | null
    readonly mapped: ReturnType<typeof mapRows>
    readonly history: DecodedRecordHistory
    readonly policyGraph: RecordGraph
    /** S2: present when `mapped` holds index skeletons. A consumer that keeps this basis (the
     * queue basis, the floor) checks `missed()` before publishing anything built from it. */
    readonly indexed?: { readonly missed: () => boolean; readonly disable: (reason: string) => void }
}
export type RecordsSession = IcmV2SessionState<PolicyBasis, ShellResultSpan>

/** One boundary precedence for policy reads and lifecycle queue membership. */
export function selectPolicyBoundary(
    current: IcmV2Boundary | null | undefined,
    newestAssistant: IcmV2Boundary | undefined,
    explicit?: IcmV2Boundary,
): IcmV2Boundary {
    return explicit ?? current ?? newestAssistant ?? "latest"
}

export function observePreparedPopulation(
    slot: IcmV2SessionState,
    input: IcmV2PreparedPopulation,
): void {
    slot.preparedPopulation = {
        assistantMessageID: input.assistantMessageID,
        boundary: input.boundary,
        population: { ...input.population, skipped: [...input.population.skipped] },
        intervals: input.intervals.map((interval) => ({ ...interval })),
    }
}

/** The same source-only echo cleaning as Core; products are applied after this pass.
 *
 * Copy-on-write (cost fix S1): returns a NEW array whose unchanged messages are the raw objects
 * themselves. A message is copied, with only its changed parts, when stripping changes a text or a
 * completed output - rare on v2, whose storage stripping removes echoed labels at `text.completed`.
 * Every consumer after this point leaves its input rows alone: `applyManagement` rebuilds the array
 * from its own copies (`apply-management.ts:249-257`), and `placeCoreCarriers`/`applyFrozen` write
 * only into those. The raw basis therefore stays the evidence every later reader of this read sees;
 * the test preload freezes it (`sealRawRows`) so an in-place writer fails. */
export function cleanSources(messages: readonly WithParts[], enabled: boolean): WithParts[] {
    return messages.map((message) => {
        const row = message.host?.row
        // CP-ctx-101 C8: Core replays no reasoning from a failed or interrupted row, so the presented view carries none
        // (`withoutDroppedReasoning`, shared with the application views and compress's staging estimate).
        const kept = withoutDroppedReasoning(message).parts
        if (!enabled) return kept === message.parts ? message : { ...message, parts: kept }
        const sourceText = row && row.type !== "location-switched" && !row.nativeWindow
        let parts: WithParts["parts"] | undefined = kept === message.parts ? undefined : kept
        kept.forEach((part, index) => {
            let next: typeof part | undefined
            // S2: an index skeleton's unloaded part belongs to a row the policy does not present;
            // its cleaned copy would be dropped, so it is left unread rather than counted a miss.
            if (unloadedLeaves(part)?.length) return
            if (part.type === "text" && sourceText) {
                const text = stripIcmMessageIdTags(part.text)
                if (text !== part.text) next = { ...part, text }
            } else if (
                part.type === "tool" &&
                part.metadata?.providerExecuted !== true &&
                part.state.status === "completed"
            ) {
                const output = stripIcmMessageIdTags(part.state.output)
                if (output !== part.state.output) next = { ...part, state: { ...part.state, output } }
            } else if (part.type === "tool" && part.metadata?.providerExecuted !== true && part.state.status === "error" && typeof part.state.error === "string") {
                // CP-ctx-087 C13: Core strips an echo from a local error.message too (CP-ocp-097 17.44).
                const error = stripIcmMessageIdTags(part.state.error)
                if (error !== part.state.error) next = { ...part, state: { ...part.state, error } }
            }
            if (next) (parts ??= [...kept])[index] = next
        })
        return parts ? { ...message, parts } : message
    })
}
export function applyFrozen(entries: readonly (Pick<CoreRecordView, "record"> & Partial<Pick<CoreRecordView, "masked" | "retired">>)[], messages: WithParts[]): void {
    const byID = new Map(messages.map((message) => [message.info.id, message]))
    for (const entry of entries) {
        if (entry.masked || entry.retired || entry.record?.kind !== "replace") continue
        const record = entry.record,
            message = byID.get(record.target.messageID)
        if (!message) continue
        if (record.field === "tool.input") {
            const part = message.parts.find(
                (part) => part.type === "tool" && part.callID === record.target.callID,
            )
            if (part?.type === "tool") part.state.input = structuredClone(record.value)
        } else if (record.field === "tool.output") {
            const part = message.parts.find(
                (part) => part.type === "tool" && part.callID === record.target.callID,
            )
            if (part?.type === "tool" && part.state.status === "completed")
                part.state.output = record.value
        } else {
            const partID =
                record.target.ordinal === undefined
                    ? message.host?.row.textPartID
                    : `${message.info.id}#${record.target.ordinal}`
            const part = message.parts.find((part) => part.type === "text" && part.id === partID)
            if (part?.type === "text") part.text = record.value
            const shell = message.parts.find(
                (part) =>
                    part.type === "tool" &&
                    part.state.status === "completed" &&
                    part.state.metadata?.icmCounted,
            )
            if (shell?.type === "tool" && shell.state.status === "completed") {
                const counted = shell.state.metadata.icmCounted as { head: string; tail: string }
                shell.state.output = record.value.slice(
                    counted.head.length,
                    record.value.length - counted.tail.length,
                )
            }
        }
    }
}

function blankSummaryFrame(source: WithParts): WithParts {
    const frame = structuredClone(source)
    for (const part of frame.parts) if (part.type === "text") part.text = ""
    return frame
}

/** Logical anchors prove presence; Core's frozen seq still owns presentation.
 * The policy reader may also restore its empty physical checkpoint frames. */
export function placeCoreCarriers(messages: WithParts[], view: CoreView,
    blocks: ReturnType<typeof deriveCurrentCompressionSnapshot>["view"]["activeBlocks"],
    carrierIDs: ReadonlyMap<number, string>, emptySummaries: readonly WithParts[] = []): void {
    if (!emptySummaries.length && !blocks.size) return
    const physical = new Map(view.rows.map((row) => [row.id as string, row.seq]))
    const carriers = new Map(view.records.map((entry) => [entry.id, entry]))
    const aliases = new Set<string>()
    for (const block of blocks.values()) {
        const entry = carriers.get(carrierIDs.get(block.blockId) ?? "")
        if (entry?.anchorSeq !== undefined) {
            const product = generateStableId("msg_icm_summary", block.anchorMessageId)
            physical.set(product, entry.anchorSeq)
            if (entry.record?.kind === "carrier" && entry.record.anchor !== block.anchorMessageId)
                aliases.add(product)
        }
    }
    for (const source of emptySummaries) {
        const frame = blankSummaryFrame(source)
        const index = messages.findIndex((message) =>
            (physical.get(message.info.id) ?? Infinity) > physical.get(source.info.id)!)
        messages.splice(index < 0 ? messages.length : index, 0, frame)
    }
    if (!aliases.size) return
    const products = messages.filter((message) => aliases.has(message.info.id))
        .sort((a, b) => physical.get(a.info.id)! - physical.get(b.info.id)!)
    const ordered: WithParts[] = []
    let next = 0
    for (const message of messages) {
        if (aliases.has(message.info.id)) continue
        while (next < products.length && physical.get(products[next].info.id)! <=
            (physical.get(message.info.id) ?? Infinity)) ordered.push(products[next++])
        ordered.push(message)
    }
    ordered.push(...products.slice(next))
    messages.splice(0, messages.length, ...ordered)
}

/** The read's result. `lateMiss` reports whether a consumer of these rows has since read an
 * unloaded leaf (S2): such a consumer discards its outputs and re-runs on the full read. */
export interface PolicyRead {
    readonly basis: PolicyBasis
    readonly rawMessages: WithParts[]
    readonly messages: WithParts[]
    readonly active: ReturnType<typeof buildManagementActiveView>
    readonly snapshot: ReturnType<typeof deriveCurrentCompressionSnapshot>
    readonly chronology: ReturnType<typeof stepChronology>
    readonly classifications: ReturnType<typeof classifyAsyncCallbacks>
    readonly indexed: boolean
    /** For an indexed read, the approximate decoded size of the bodies it fetched (row-index
     * `approxRowBytes`); undefined for a full read. A caller retaining the read holds these (D3 review S3). */
    readonly hydratedBytes?: number
    readonly lateMiss: () => boolean
}
type Policy = NonNullable<RecordsSession["policy"]>
type SlotWrites = Partial<Pick<RecordsSession, "ownerState" | "forkRegionLaunches" | "latestViewRevision" | "population" |
    "boundary" | "shellResultSpans" | "queueBasis" | "lastPolicyReadMs">>

/** Cost fix S2 (design section 11.10; review F1): an indexed attempt computes on a detached working
 * state. Every container the live policy holds (Map, Set, array, plain object), and each container
 * directly inside one, is copied, so no in-place write reaches the live state before the attempt's one
 * synchronous publication. Publication then writes each copy back into its own original, so every
 * holder keeps its identity; a field the attempt REPLACED is assigned, as on the full read. Not
 * copied: the output-authority graph (immutable and only ever replaced, cost fix D4), the shared
 * counter registry, and the message-ref maps, which the read replaces before any use. */
const NOT_COPIED: ReadonlySet<PropertyKey> = new Set(["outputAuthority", "ordinaryCounters", "messageRefs"])
const plainObject = (value: object) => {
    const proto = Object.getPrototypeOf(value)
    return proto === Object.prototype || proto === null
}
type Originals = WeakMap<object, object>
function copyContainer(value: unknown, originals: Originals, depth: number): unknown {
    if (depth <= 0 || value === null || typeof value !== "object" || Object.isFrozen(value)) return value
    let copy: object
    if (value instanceof Map) copy = new Map([...value].map(([key, item]) => [key, copyContainer(item, originals, depth - 1)]))
    else if (value instanceof Set) copy = new Set(value)
    else if (Array.isArray(value)) copy = value.map((item) => copyContainer(item, originals, depth - 1))
    else if (plainObject(value)) {
        const descriptors = Object.getOwnPropertyDescriptors(value)
        for (const descriptor of Object.values(descriptors))
            if ("value" in descriptor) descriptor.value = copyContainer(descriptor.value, originals, depth - 1)
        copy = Object.create(Object.getPrototypeOf(value), descriptors)
    } else return value
    originals.set(copy, value)
    return copy
}
/** Write a copy back into its original, recursively; returns the value the holder keeps. */
function writeBack(value: unknown, originals: Originals): unknown {
    if (value === null || typeof value !== "object") return value
    const original = originals.get(value)
    if (!original) return value
    if (original instanceof Map && value instanceof Map) {
        for (const key of [...original.keys()]) if (!value.has(key)) original.delete(key)
        for (const [key, item] of value) original.set(key, writeBack(item, originals))
    } else if (original instanceof Set && value instanceof Set) {
        original.clear()
        for (const item of value) original.add(item)
    } else if (Array.isArray(original) && Array.isArray(value)) {
        original.splice(0, original.length, ...value.map((item) => writeBack(item, originals)))
    } else {
        const target = original as Record<string, unknown>, source = value as Record<string, unknown>
        for (const key of Object.keys(target)) if (!Object.hasOwn(source, key)) delete target[key]
        for (const key of Object.keys(source)) {
            const descriptor = Object.getOwnPropertyDescriptor(source, key)!
            if ("value" in descriptor) target[key] = writeBack(descriptor.value, originals)
        }
    }
    return original
}
function detachPolicy(live: Policy): { working: Policy; originals: Originals } {
    const originals: Originals = new WeakMap()
    const descriptors = Object.getOwnPropertyDescriptors(live) as Record<PropertyKey, PropertyDescriptor>
    for (const key of Reflect.ownKeys(descriptors)) {
        const descriptor = descriptors[key]
        if ("value" in descriptor && !NOT_COPIED.has(key)) descriptor.value = copyContainer(descriptor.value, originals, 2)
    }
    // Recheck SH1: the overflow transaction's degradation packet sits one level below that copy, and
    // recordDegradation/recordDroppedCandidate append to its arrays in place. Own it and its arrays.
    const transaction = (descriptors.overflowBoundEffects?.value as { transaction?: { degradation?: unknown } | null } | undefined)?.transaction
    if (transaction && originals.has(transaction) && transaction.degradation)
        transaction.degradation = copyContainer(transaction.degradation, originals, 2)
    // Created, not assigned (CP-046 forbids replacing contextAwareness); its copy is written back.
    return { working: Object.create(Object.getPrototypeOf(live), descriptors) as Policy, originals }
}
/** Synchronous, after admission: copies go back into their originals; replaced fields are assigned. */
function publishPolicy(live: Policy, working: Policy, originals: Originals) {
    for (const key of Reflect.ownKeys(working)) {
        const descriptor = Object.getOwnPropertyDescriptor(working, key)!
        if (!("value" in descriptor)) continue
        const next = descriptor.value, previous = (live as unknown as Record<PropertyKey, unknown>)[key]
        const original = next !== null && typeof next === "object" ? originals.get(next) : undefined
        if (original !== undefined && original === previous) { writeBack(next, originals); continue }
        if (next !== previous) (live as unknown as Record<PropertyKey, unknown>)[key] = next
    }
}

/** A detached attempt wrote live state (test guard only). Never a miss: it always surfaces. */
export class IcmV2LiveWriteViolation extends Error {
    constructor(readonly path: string) {
        super(`ICM row index attempt wrote live policy state before publication (test guard): ${path}`)
        this.name = "IcmV2LiveWriteViolation"
    }
}
const liveWriteViolations: string[] = []
let stageBPlant: ((live: Policy, working: Policy) => void) | undefined
/** Test-only: run at the start of an indexed attempt's detached computation (a deliberate live write
 * here is what the guard must catch, miss or no miss). */
export function plantStageBForTests(plant?: (live: Policy, working: Policy) => void): void {
    if (!rawFreezeActive()) throw new Error("plantStageBForTests is test-only")
    stageBPlant = plant
}
/** Test-only: violations recorded since the last call, including any a caller swallowed. */
export function takeLiveWriteViolationsForTests(): string[] { return liveWriteViolations.splice(0) }
/** One detached attempt over `live`, for a consumer of an indexed read (render). `publish` writes
 * the attempt's state into `live`; `discard` drops it. Both run the test guard. */
export function detachedAttempt(live: Policy, root: object = live) {
    const before = rawFreezeActive() ? liveFingerprint(root) : undefined
    const { working, originals } = detachPolicy(live)
    const guard = () => {
        if (before === undefined) return
        const changed = firstDifference(before, liveFingerprint(root))
        if (changed) { liveWriteViolations.push(changed); throw new IcmV2LiveWriteViolation(changed) }
    }
    let published = false
    return {
        working,
        publish() { guard(); publishPolicy(live, working, originals); published = true },
        /** Drop the attempt. After a publication there is nothing left to discard. */
        discard() { if (!published) guard() },
    }
}
/** Test-only witness that a detached attempt wrote nothing live. Accessors are not invoked. */
function liveFingerprint(root: unknown): unknown {
    const seen = new Map<object, number>()
    const walk = (value: unknown): unknown => {
        if (typeof value === "function") return "[fn]"
        if (typeof value === "bigint") return `${value}n`
        if (value === null || typeof value !== "object") return value
        if (seen.has(value)) return `[ref ${seen.get(value)}]`
        seen.set(value, seen.size)
        if (value instanceof Map) return ["Map", [...value].map(([key, item]) => [walk(key), walk(item)])]
        if (value instanceof Set) return ["Set", [...value].map(walk)]
        if (Array.isArray(value)) return value.map(walk)
        const out: Record<string, unknown> = {}
        for (const key of Object.keys(value)) {
            const descriptor = Object.getOwnPropertyDescriptor(value, key)!
            out[key] = "value" in descriptor ? walk(descriptor.value) : "[accessor]"
        }
        return out
    }
    return walk(root)
}
/** The first path at which two fingerprints differ, for the test guard's message. */
function firstDifference(a: unknown, b: unknown, path = ""): string | undefined {
    if (JSON.stringify(a) === JSON.stringify(b)) return undefined
    if (a && b && typeof a === "object" && typeof b === "object") {
        for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
            const found = firstDifference((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], `${path}.${key}`)
            if (found) return found
        }
    }
    return path || "(root)"
}
function stagedBlockIds(policy: Policy): ReadonlySet<number> | undefined {
    if (!policy.stagedOps.length) return undefined
    const ids = new Set<number>()
    for (const op of policy.stagedOps) {
        if ("blocks" in op && Array.isArray(op.blocks)) for (const block of op.blocks) ids.add(block.blockId)
        if ("consumedBlockIds" in op && Array.isArray(op.consumedBlockIds)) for (const id of op.consumedBlockIds) ids.add(id)
    }
    return ids
}
const sameIds = (a: ReadonlySet<number> | undefined, b: ReadonlySet<number> | undefined) =>
    (a?.size ?? 0) === (b?.size ?? 0) && [...(a ?? [])].every((id) => b!.has(id))
/** The detached attempt of one indexed read, so its exceptional exits run the test guard. */
interface AttemptHolder { attempt?: ReturnType<typeof detachedAttempt>; seed?: RowIndexSeedTicket }
const MISSED = Symbol("icm-row-index-miss")
/** observeBlockHighWater's own predicate: whether reading this view would raise the high-water. */
const raisesHighWater = (state: { readonly blockLabelHighWater: number }, view: Pick<CoreView, "records">) =>
    view.records.some((record) => {
        const id = censusBlockId(record.meta)
        return id !== undefined && id > state.blockLabelHighWater
    })

/** One fresh pair of raw reads per action. No cross-request cache of history or eligibility.
 *
 * Cost fix S2: with `rows` (the session's stored-row index, `row-index.ts`), the read first runs as
 * one detached ATTEMPT that fetches only the bodies its policy can read. Nothing live is written
 * across an await; after the last await, admission, the computation on a detached working state,
 * the miss-ledger check and the publication run in one synchronous section. A miss, or an
 * `IcmV2UnloadedBody`, discards the attempt (there is nothing to restore) and the read runs again
 * on today's full read, which also serves every decline. */
export async function readPolicyView(
    core: RecordCore,
    sessionID: Session.ID,
    slot: RecordsSession,
    config: PluginConfig,
    logger: Logger,
    boundary?: IcmV2Boundary,
    current?: () => boolean,
    operation?: IcmV2Application,
    pricing = false,
    /** D3: a row capture or management tool reads past a SUSPENDED own application, as v1 staged and
     * transformed under a tombstoned lane; any writer still refuses until settle. */
    admitSuspended = false,
    rows?: RowSource,
    /** Cost fix D2: a cold session's lifecycle restore reuses the raw rows its restore selection already read,
     * brought current through S14 (driver-services). Undefined (or an undefined result) reads in full. */
    fullRaw?: () => Promise<readonly unknown[] | undefined>,
    /** Gap Phase 2 G4-A: the cold derive's offered decode, taken once by this full read when every decode input is
     * equal (cold-decode.ts). Undefined decodes as today. */
    sharedDecode?: () => ColdDecodeOffer | undefined,
    /** Gap Phase 2 G5: seed the stored-row index from this full read (the cold restore's), with a ticket the caller
     * minted before it. Used only when no index attempt supplied its own seed. */
    coldSeed?: (raw: readonly unknown[], view: View) => void,
): Promise<PolicyRead> {
    let seedTicket: RowIndexSeedTicket | undefined
    if (rows?.available(sessionID)) {
        const ledger = createMissLedger()
        const holder: AttemptHolder = {}
        let read: PolicyRead | typeof MISSED | undefined
        try {
            read = await readOnce(core, sessionID, slot, config, logger, boundary, current, operation, pricing, admitSuspended, { rows, ledger, holder })
        } catch (error) {
            // F1: the test guard runs on every exit of a detached attempt, and its violation is
            // never mistaken for a miss, even when the attempt also missed.
            if (error instanceof IcmV2LiveWriteViolation) throw error
            holder.attempt?.discard()
            if (!attemptMissed(ledger, error)) throw error
            read = MISSED
            logger.debug("ICM row index attempt discarded", { attempt: "discarded", cause: String(error),
                misses: ledger.misses.slice(0, 4) })
        }
        if (read !== MISSED && read) {
            // F2: from here on a consumer's read of an unloaded leaf throws as well as recording.
            ledger.strict = true
            return read
        }
        seedTicket = holder.seed
        if (read === MISSED) {
            const first = ledger.misses[0]
            rows.disable(sessionID, first ? `${first.rowID} ${first.field}` : "IcmV2UnloadedBody")
        }
    }
    // Seeding: an attempt that declined for want of an index captured S14 first; this full read, made
    // after that capture, seeds the index from the rows it reads anyway (row-index.ts header).
    const ticket = seedTicket
    const seed = rows && ticket ? (raw: readonly unknown[], view: CoreView) => rows.seed(sessionID, raw, view as unknown as View, ticket)
        : coldSeed && ((raw: readonly unknown[], view: CoreView) => coldSeed(raw, view as unknown as View))
    return (await readOnce(core, sessionID, slot, config, logger, boundary, current, operation, pricing, admitSuspended, undefined, seed, fullRaw, sharedDecode)) as PolicyRead
}

async function readOnce(
    core: RecordCore,
    sessionID: Session.ID,
    slot: RecordsSession,
    config: PluginConfig,
    logger: Logger,
    boundary: IcmV2Boundary | undefined,
    current: (() => boolean) | undefined,
    operation: IcmV2Application | undefined,
    pricing: boolean,
    admitSuspended: boolean,
    index?: { readonly rows: RowSource; readonly ledger: MissLedger; readonly holder: AttemptHolder },
    seed?: (raw: readonly unknown[], view: CoreView) => void,
    fullRaw?: () => Promise<readonly unknown[] | undefined>,
    sharedDecode?: () => ColdDecodeOffer | undefined,
): Promise<PolicyRead | typeof MISSED | undefined> {
    const policy = slot.policy
    const ready = () => {
        if (operation) operation.check()
        else assertIcmReady(core, sessionID, slot, admitSuspended)
        if (slot.policy !== policy)
            throw new IcmV2ReadinessDeclined("ICM policy read authorization is no longer current; retry the action")
    }
    ready()
    if (!policy) throw new Error("ICM policy state must be initialized by the session owner")
    const refuse = captureHandoverRefusal(core, sessionID)
    const started = performance.now()
    let bodies: readonly StoredRow[]
    let unscoped: CoreView
    let selectedBoundary: IcmV2Boundary
    let hydratedBytes: number | undefined
    let fullRows: readonly unknown[] | undefined
    // The demand's policy inputs; admission below declines this indexed attempt if they moved.
    const demandedPrepared = slot.preparedPopulation, demandedStaged = index ? stagedBlockIds(policy) : undefined
    if (index) {
        const hydrated = await index.rows.hydrate({
            sessionID,
            view: async (selected) => (await core.view(sessionID, { presented: false, boundary: selected, bodies: true })) as unknown as View,
            select: (newest) => selectPolicyBoundary(slot.boundary, newest?.model as IcmV2Boundary | undefined, boundary),
            demand: { prepared: demandedPrepared?.intervals, stagedBlockIds: demandedStaged },
            check: () => {
                ready()
                if (current && !current()) throw new IcmV2Superseded("ICM policy preparation was superseded")
            },
            onSeedTicket: (ticket) => { index.holder.seed = ticket },
        })
        if (!hydrated) return undefined
        bodies = hydrated.rows
        hydratedBytes = hydrated.hydratedBytes
        unscoped = hydrated.view as unknown as CoreView
        selectedBoundary = hydrated.boundary
    } else {
        const raw = (await fullRaw?.()) ?? await core.bodies(sessionID, undefined, { presented: false })
        fullRows = raw
        bodies = raw as unknown as readonly StoredRow[]
        selectedBoundary = selectPolicyBoundary(slot.boundary,
            bodies.findLast((row) => row.type === "assistant")?.model as IcmV2Boundary | undefined, boundary)
        unscoped = await core.view(sessionID, {
            presented: false,
            boundary: selectedBoundary,
            bodies: true,
        })
        seed?.(raw, unscoped)
    }
    const newestAssistant = bodies.findLast((row) => row.type === "assistant")
    const handover = handoverBoundaryOf(unscoped, bodies)
    rejectHandedOver(unscoped, handover, refuse)
    // CP-ctx-103 M5: a session another owner took over is past its handover mark, and its state is that
    // owner's. Refuse it as not managed before anything decodes it.
    if (unscoped.owner !== "icm") { refuse?.(); throw new Error(ICM_NOT_MANAGING) }
    // Review F2 (R5): ICM took the session back: another tenure than this entry's. The entry is the earlier tenure's
    // (its phase, queue and grants included); set it aside, and the caller's retry restores the current one from Core.
    if (tenureChanged(unscoped, lifetimeTenureOf(slot.accounting))) { refuse?.(); throw new IcmV2Superseded("ICM policy preparation was superseded") }
    const view = scopeToHandover(unscoped, handover)
    if (!view.population) throw new Error("ICM Core view omitted its named population")
    // Keep inherited, memory-only normalization until the child's first write.
    // Thereafter use the stored value from this CAS read, not stale entry memory.
    const stored = unscoped.state ? decodeIcmV2State(unscoped.state) : null
    if (!operation && !pricing && stored && pendingIcmV2Normalizations(view, stored).length)
        throw new CorePreInstallRefusal("ICM normalization must settle before publishing a policy view")
    const ownerState =
        slot.ownerState.writerSessionID !== sessionID
            ? (
                  await loadIcmV2State(
                      core,
                      sessionID,
                      selectedBoundary === "latest"
                           ? unscoped
                          : await core.view(sessionID, { presented: false, boundary: "latest" }),
                  )
              ).state
            : stored?.writerSessionID === sessionID
              ? stored
              // S2/R3: a copy when the high-water below would raise it, so the live owner state is never
              // written across the runtime load's await; the copy is installed only at publication.
              : raisesHighWater(slot.ownerState, unscoped) ? { ...slot.ownerState } : slot.ownerState
    ready()
    observeBlockHighWater(ownerState, unscoped)
    const companions = ownerState.importedCompanions.filter((seq) => handover === null || seq >= handover)
    const mapped = mapRows(sessionID, scopeHandoverBodies(unscoped, bodies, handover), view.rows, companions,
        { seal: false, ledger: index?.ledger })
    const model =
        typeof selectedBoundary === "object" ? selectedBoundary : (newestAssistant?.model as any)
    for (const message of mapped.messages) {
        if (message.host && model)
            message.host.request = {
                agent: policy.agentName ?? String(newestAssistant?.agent ?? ""),
                model,
            }
        if (message.info.role === "user" && model)
            Object.assign(message.info, {
                agent: policy.agentName ?? "build",
                model: { providerID: model.providerID, modelID: model.id },
            })
    }
    // Annotated; from here on this read's raw rows are shared evidence (test-only freeze).
    sealRawRows(mapped.messages)
    sealMessagesForIndex(mapped.messages) // S3a: one raw index per read, shared by its consumers
    const projectedRecords = policyRecords(view, await loadContextRuntime())
    const forkRegions = forkRegionCensus(view, slot.forkRegionLaunches, mapped)
    // R-83's rejected retirement is still an enrolled, Core-visible foreign product.
    // Exclude only the proved orphan from ICM ownership, never from presentation.
    const readable = forkRegions.orphaned.size ? {
        ...view, records: view.records.filter((entry) => !forkRegions.orphaned.has(entry.id)),
    } : view
    // The runtime load (or the reads above it) may have yielded to a warm
    // writer. Do not install an older graph/K-8 or lower its observation revision.
    // A fresh action retries; transport-floor callers retain their withholding path.
    if ((slot.latestViewRevision ?? -1) > view.revision)
        throw new CorePolicyReadOvertaken(
            "ICM policy read was overtaken by a newer context change; retry the action",
        )
    if (current && !current()) throw new IcmV2Superseded("ICM policy preparation was superseded")
    // From here to the return there is no await: admission, computation, the ledger check and the
    // publication form one synchronous section (S2/R3).
    let history: DecodedRecordHistory, policyGraph: RecordGraph
    const entries = projectedRecords.filter((entry) => !forkRegions.orphaned.has(entry.id))
    // Gap Phase 2 G4-A: a cold full read takes its derive's private decode, once, when every decode argument is equal.
    // Review c747e685 F1: taking and matching the offer is optional; a failure there decodes as before G4-A. Genuine
    // codec refusals and the test guard below stay inside the decode's own boundary.
    let shared: ReturnType<typeof matchColdDecode> | undefined
    try {
        const offered = !index && sharedDecode ? sharedDecode() : undefined
        const keyStart = performance.now()
        shared = offered && matchColdDecode(offered, fullRows, coldDecodeKey(readable, handover, companions, ownerState.blockLabelHighWater, entries, entries))
        if (offered && shared) logger.debug(shared.graph ? "ICM cold decode shared" : "ICM cold decode not shared", { graph: !!shared.graph,
            history: !!shared.history, ...(shared.reason ? { reason: shared.reason } : {}), cloneMs: offered.cloneMs, keyMs: performance.now() - keyStart,
            savedMs: (shared.graph ? offered.decodeMs.graph : 0) + (shared.history ? offered.decodeMs.history : 0) })
    } catch (error) {
        shared = undefined
        logger.debug("ICM cold decode not shared", { reason: "offer unavailable", error: String(error) })
    }
    try {
        history = shared?.history ?? readRecordHistory(readable, mapped, ownerState.blockLabelHighWater, entries)
        policyGraph = shared?.graph ?? readPolicyRecordGraph(readable, mapped, ownerState.blockLabelHighWater, entries)
        // Test mode decodes afresh: a key input the share missed fails its test instead of passing silently.
        if (shared?.graph && rawFreezeActive() && (!isDeepStrictEqual(policyGraph, readPolicyRecordGraph(readable, mapped, ownerState.blockLabelHighWater, entries)) ||
            shared.history && !isDeepStrictEqual(history, readRecordHistory(readable, mapped, ownerState.blockLabelHighWater, entries))))
            throw new Error("ICM shared cold decode differs from a fresh decode (test guard)")
    } catch (error) {
        if (error instanceof CoreRecordReadRefusal && !(index && attemptMissed(index.ledger, error))) {
            const key = `${sessionID}\0${error.recordID}`
            if (!reportedReadRefusals.has(key)) {
                reportedReadRefusals.add(key)
                logger.warn(
                    "ICM record read refused; management is unavailable and presentation is unchanged",
                    {
                        record: error.recordID,
                        kind: error.recordKind,
                        cause: error.detail,
                    },
                )
            }
        }
        throw error
    }
    const classifications = classifyAsyncCallbacks(mapped.messages)
    const withholding = selectWithholdingHeads(policyGraph.withholding)
    const withheldCalls = new Set<string>(),
        withheldRegions = new Set<string>()
    for (const entry of withholding) {
        if (entry.masked || entry.record?.kind !== "replace") continue
        const record = entry.record
        if (record.field === "tool.output") withheldCalls.add(record.target.callID)
        else if (record.field === "text") {
            const shell = mapped.shells.get(record.target.messageID)
            if (shell) withheldCalls.add(shell.callID)
            const callback = classifications.get(record.target.messageID)
            if (callback?.kind === "classified")
                withheldRegions.add(
                    asyncRegionKey({
                        kind: "async-task-return-region",
                        parentMessageId: record.target.messageID,
                        partId: callback.witness.partId,
                        region: callback.value.regionTag,
                    }),
                )
        }
    }
    if (current && !current()) throw new IcmV2Superseded("ICM policy preparation was superseded")
    ready()
    // F2: the demand was computed before the awaits. If another action has since staged or unstaged a
    // plan, or a new preparation moved the prepared intervals, the prefetched set may not cover what
    // this policy reads: decline this indexed attempt (a full read, the index stays enabled).
    if (index && (slot.preparedPopulation !== demandedPrepared || !sameIds(demandedStaged, stagedBlockIds(policy)))) {
        logger.debug("ICM row index attempt declined; the staged plan or prepared population moved during hydration")
        return undefined
    }
    // Admitted. An indexed attempt computes on a detached working state and a local record of the
    // slot fields; the full read keeps today's in-place writes.
    const live = policy
    const attempt = index ? detachedAttempt(live, { policy: live, slot }) : undefined
    if (index) index.holder.attempt = attempt
    const target = attempt ? attempt.working : live
    if (attempt) stageBPlant?.(live, target)
    const writes: SlotWrites = {}
    applyPolicyHistory(target, ownerState, slot.ownerState)
    writes.ownerState = ownerState
    // Durable reconstruction must not reuse a label allocated by a warm writer
    // but not yet saved in K-8. Keep the live high-water when replacing the graph.
    policyGraph.graph.nextCompressBlockId = Math.max(
        policyGraph.graph.nextCompressBlockId,
        target.outputAuthority.nextCompressBlockId,
    )
    target.outputAuthority = policyGraph.graph
    target.manage.regionRevisions = policyGraph.regions
    target.manage.regionEvidence = policyGraph.evidence
    target.overflowWithheldCallIds = withheldCalls
    target.overflowWithheldRegionKeys = withheldRegions
    const seqs = new Map(view.rows.map((row) => [row.id as string, row.seq]))
    target.icmPopulation = {
        boundary: view.population.boundary,
        skipped: new Set(view.population.skipped),
        seqByMessageId: seqs,
    }
    writes.forkRegionLaunches = forkRegions.launches
    writes.latestViewRevision = view.revision
    writes.population = view.population
    if (boundary !== undefined) writes.boundary = boundary
    writes.shellResultSpans = new Map(
        [...mapped.shells].map(([id, span]) => [id as SessionMessage.ID, span]),
    )
    target.messageRefs = { byRawId: new Map(), byRef: new Map(), nextRef: 0 }
    for (const row of view.rows)
        if (row.ordinal !== undefined) {
            const ref = formatMessageRef(row.ordinal)
            target.messageRefs.byRawId.set(row.id, ref)
            target.messageRefs.byRef.set(ref, row.id)
            target.messageRefs.nextRef = Math.max(target.messageRefs.nextRef, row.ordinal + 1)
        }
    const snapshot = deriveCurrentCompressionSnapshot(target, mapped.messages)
    const prepared = slot.preparedPopulation
    const clockPopulation = prepared?.population ?? view.population
    const max = prepared ? Math.max(-1, ...prepared.intervals.map((interval) => interval.hi)) : -1
    const omitted = prepared
        ? new Set(
              view.rows
                  .filter(
                      (row) =>
                          row.seq <= max &&
                          !prepared.intervals.some(
                              (interval) => row.seq >= interval.lo && row.seq <= interval.hi,
                          ),
                  )
                  .map((row) => row.id),
          )
        : snapshot.view.omittedMessageIds
    const chronology = stepChronology(
        {
            ...target,
            icmPopulation: {
                boundary: clockPopulation.boundary,
                skipped: new Set(clockPopulation.skipped),
                seqByMessageId: seqs,
            },
        },
        mapped.messages,
        omitted,
        { includeToolParts: true },
    )
    target.currentStep = prepared
        ? (chronology.stepAtMessage.get(prepared.assistantMessageID) ?? chronology.total)
        : chronology.total
    const active = buildManagementActiveView(
        target,
        mapped.messages,
        snapshot.raw.orderedToolCallIds,
        undefined,
        snapshot,
    )
    syncToolCache(
        target,
        config,
        logger,
        mapped.messages,
        snapshot.view.omittedMessageIds,
        active,
        chronology,
    )
    buildToolIdList(target, mapped.messages, logger, snapshot.view.omittedMessageIds)
    if (target.contextAwareness.managementPhaseActive)
        growManageableIdMap(target, config, logger, mapped.messages, active)
    // S1: no whole-session clone. Only stripping copies, and only what it changes.
    const messages = cleanSources(mapped.messages, view.template !== null)
    const renderConfig = {
        ...config,
        tools: {
            ...config.tools,
            settings: { ...config.tools.settings, appliedCallPlaceholders: false },
        },
    }
    applyManagement(target, logger, renderConfig, messages, {
        preManagementClassifications: classifications,
    })
    // Q-AF omits As logically, never the physical checkpoint frame. Restore only its
    // empty body, at the frozen Core placement (R-68/R-73), not a second v1 marker.
    const emptySummaries = mapped.messages.filter(
        (message) =>
            isSummaryCompaction(message) &&
            snapshot.view.omittedMessageIds.has(message.info.id) &&
            !isNativelyCompacted(target, message),
    )
    placeCoreCarriers(messages, view, snapshot.view.activeBlocks, policyGraph.carriers, emptySummaries)
    const extra = [
        ...policyGraph.appliedInputs,
        ...withholding,
        ...view.records.filter(
            (entry) => !entry.retired && !entry.masked &&
                ((entry.meta as any)?.kind === "region" || forkRegions.orphaned.has(entry.id)),
        ),
    ].sort((a, b) => a.createdSeq - b.createdSeq)
    applyFrozen(extra, messages)
    const droppedParents = new Set(
        projectedRecords
            .filter((entry) => !entry.masked && entry.kind === "dropItem")
            .flatMap((entry) =>
                entry.record?.kind === "dropItem" ? [entry.record.target.messageID as string] : [],
            ),
    )
    const presented = messages.filter(
        (message) =>
            !isNativelyCompacted(target, message) &&
            // CP-ctx-101 C1: Core sends nothing from a refused row; the census and compress's view follow the request.
            !isReplayExcluded(message) &&
            !(
                view.template?.emit !== true &&
                droppedParents.has(message.info.id) &&
                message.parts.every(
                    (part) => part.type === "step-start" || part.type === "step-finish",
                )
            ),
    )
    const basis: PolicyBasis = {
        revision: view.revision,
        handoverBoundary: handover,
        boundary: selectedBoundary,
        view,
        mapped,
        history,
        policyGraph,
        ...(index ? { indexed: { missed: () => index.ledger.misses.length > 0,
            disable: (reason: string) => index.rows.disable(sessionID, reason) } } : {}),
    }
    writes.queueBasis = target.stagedOps.length ? basis : null
    if (attempt) {
        // The ledger check: an attempt that read any unloaded leaf publishes nothing.
        if (index!.ledger.misses.length) { attempt.discard(); return MISSED }
        attempt.publish()
    }
    for (const seq of mapped.skippedCompanions)
        logger.warn("ICM imported companion skipped; its current row shape does not prove a pair", {
            seq,
        })
    for (const rowID of mapped.unparsedShells)
        logger.warn("ICM user shell result stays message-scale; its body span is not exact", {
            rowID,
        })
    writes.lastPolicyReadMs = performance.now() - started
    Object.assign(slot, writes)
    const ledger = index?.ledger
    return {
        basis,
        rawMessages: mapped.messages,
        messages: presented,
        active,
        snapshot,
        chronology,
        classifications,
        indexed: !!index,
        hydratedBytes,
        lateMiss: () => !!ledger?.misses.length,
    }
}

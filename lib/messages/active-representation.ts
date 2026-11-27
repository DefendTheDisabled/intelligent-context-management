import { isDeepStrictEqual } from "node:util"
import type { ToolPart } from "@opencode-ai/sdk/v2"
import { hostToolView, toolBodyEditable } from "../host/tool-binding"
import type { OutputAuthorityCandidateGraph } from "../state/output-authority-candidate-graph"
import type { AsyncRegionJournal, AsyncRegionRevision } from "./async-task-return"
import type { OverflowTokenCounter } from "../token-utils"

import type {
    AuthoredMutationKey,
    ActiveOutput,
    ActivePruneRepr,
    ActiveRepresentationTable,
    CanonicalToolPart,
    CommitBoundary,
    DeepReadonly,
    MaterializationSnapshot,
    MatrixOperation,
    OperationClassification,
    RawMessageIndex,
    ResolvedTargetIdentity,
    ResolvedTerminalTarget,
    ExternalBodylessReason,
    TargetAddress,
    TargetIdentityResolution,
    TerminalToolForm,
    ToolRepresentation,
    ToolRevision,
    ToolRevisionJournal,
    WithParts,
} from "../state/types"

/**
 * CP-038 §2.13 — the total active-representation algebra, and §2.11's normative operation
 * matrix.
 *
 * This module is the ONLY place permitted to inspect host-raw body/form or construct a
 * canonical part (AM-6's static parity gate; the named exception is the v3 migration
 * adapter). Every consumer — the renderer, distill, prune, the queue compiler, valuation,
 * compress, overflow, feedback, migration, fork, context/stats — reads its answer from
 * here rather than deriving its own (F-76). That single-sourcing is the fix for defect 3:
 * re-distilling an already-distilled output must read what the model currently sees, never
 * the hidden raw underneath it.
 *
 * Two invariants worth stating at the top because they are easy to erode:
 *   AM-1  Visible-body variants carry an immutable, already-materialized `canonicalPart`.
 *         `journal-part-removed`, `external-bodyless`, `nonterminal` and `absent` expose
 *         NO part and no body, so hidden source cannot be resurrected through them.
 *   AM-4  `canonicalPart` is the body BEFORE request presentation. Overflow withholding
 *         text, `<icm-id>` suffixes and appended status/directive messages are applied
 *         later by request-presentation and never feed back here.
 */

// The exact v3 replacement bytes. These live here rather than in apply-management because
// the renderer depends on the algebra, not the reverse; apply-management re-exports them
// so existing importers are unaffected. Byte-identity with v3 is a Do-No-Harm requirement
// (§11: "no-management / no-replay-change request bytes ... byte-identical").
export const REMOVED_TOOL_OUTPUT_REPLACEMENT = "[Output removed — information served its purpose]"
export const REMOVED_TOOL_ERROR_INPUT_REPLACEMENT = "[input removed due to failed tool call]"
export const REMOVED_QUESTION_INPUT_REPLACEMENT = "[questions removed - see output for user's answers]"

export interface AppliedCallEntry {
    compressBlockId?: number
    distillRevisionCount: number
    distillProducts: string[]
}
export type AppliedCallIndex = ReadonlyMap<string, AppliedCallEntry>
export interface AppliedCallCounting {
    readonly counter: OverflowTokenCounter
    /** Session scope prevents independently authored transcripts from sharing cache keys. */
    readonly scope?: string
    readonly onDegradation?: () => void
}
// Stored call inputs and counter arithmetic are immutable. Keep decisions, not another copy
// of authored text. Failed counts are not memoized, so a later render can retry the counter.
const appliedCallTokenDecisions = new Map<string, Map<string, boolean>>()
export const appliedCallKey = (messageId: string, partId: string, callId: string): string =>
    `${messageId}\0${partId}\0${callId}`
/**
 * How an applied call shows in place of its summary or distillation.
 *
 * CP-ctx-088 — an applied `compress` call shows no `content.summary`; a top-level
 * `applied_as: "bN"`, written last, names the block it was applied as. The field the agent fills
 * holds no copyable text. `applied_as` is historical attribution (CP-ctx-077 D5): it does not
 * promise that block `bN` still exists or grant anything, and a later carry, replacement or prune
 * of the block leaves the old call shown this way regardless.
 *
 * CP-ctx-083 — an applied `extract-distill` target still shows the stub below in place of its
 * distillation. `appliedSummaryPlaceholder` is no longer presented; it stays for tests and
 * controls. CP-ctx-077's earlier forms (`[Applied as block bN; summary text omitted]`,
 * `[Applied to this target; distillation text omitted]`) and both CP-ctx-083 forms are still
 * refused as new text by `compress-utils.ts::isAppliedCallPlaceholder`.
 *
 * Calls applied earlier take the current form too, derived from the same application records;
 * stored inputs are never edited. On v1 (ICM 2.x) presentation is recomputed on every render. On
 * native 3.x the presented input is a Core-stored replacement record, which generation-driven
 * reconciliation (`host/v2/applied-calls.ts`) supersedes: a first preparation schedules or
 * revalidates the work and a later one installs the ready change, so the new form appears at a
 * later preparation, not on a fixed request.
 */
export const APPLIED_DISTILLATION_PLACEHOLDER =
    "[this text is a placeholder stub; the distillation was applied to this target]"
export const appliedSummaryPlaceholder = (blockId: number): string =>
    `[this text is a placeholder stub; this call's summary was applied as block b${blockId}]`

/** The historical evidence this index actually reads. The record reader can project
 * it without loading omitted source bodies or constructing a second policy graph. */
export interface AppliedCallGraph {
    readonly records: readonly (
        | { readonly kind: "exact-compress"; readonly authoredKey?: AuthoredMutationKey;
            readonly createdBlockId: number; readonly commit: CommitBoundary }
        | { readonly kind: "legacy-compress" | "block-removal" }
        | { readonly kind: "recorded-v6-exact-compress";
            readonly record: { readonly kind: "exact-compress"; readonly authoredKey?: AuthoredMutationKey;
                readonly createdBlockId: number; readonly commit: CommitBoundary } }
    )[]
    readonly outputs: { readonly revisions: Readonly<Record<string, { readonly revisions: readonly (ToolRevision | { source: "migration-barrier" })[] }>> }
}

/** CP-ctx-077: historical application evidence, not current product visibility or refs. */
export function deriveAppliedCallIndex(
    graph: AppliedCallGraph,
    regions: AsyncRegionJournal,
    survives: (commit: CommitBoundary) => boolean,
): AppliedCallIndex {
    const index = new Map<string, AppliedCallEntry>()
    const entryFor = (key: { messageId: string; partId: string; callId: string } | undefined) => {
        if (!key || ![key.messageId, key.partId, key.callId].every((id) => typeof id === "string" && id.length > 0)) return
        const id = appliedCallKey(key.messageId, key.partId, key.callId)
        if (!index.has(id)) index.set(id, { distillRevisionCount: 0, distillProducts: [] })
        return index.get(id)!
    }
    for (const wrapper of graph.records) {
        const record = wrapper.kind === "recorded-v6-exact-compress" ? wrapper.record : wrapper
        if (record.kind !== "exact-compress" || !record.authoredKey || !survives(record.commit)) continue
        const entry = entryFor(record.authoredKey)
        if (entry) entry.compressBlockId = record.createdBlockId
    }
    const addRevision = (revision: ToolRevision | AsyncRegionRevision | { source: "migration-barrier" }) => {
        if (revision.source !== "extract-distill" || revision.representation.kind !== "extract-distill" ||
            !revision.authoredKey || !survives(revision.commit)) return
        const entry = entryFor(revision.authoredKey)
        if (entry) {
            entry.distillRevisionCount++
            entry.distillProducts.push(revision.representation.text)
        }
    }
    for (const stream of Object.values(graph.outputs.revisions)) {
        for (const revision of stream.revisions) addRevision(revision)
    }
    for (const revisions of Object.values(regions)) {
        for (const revision of revisions) addRevision(revision)
    }
    return index
}

/** The two undo indices cannot differ until an authored commit has died. */
export function hasDeadAuthoredCall(
    graph: OutputAuthorityCandidateGraph,
    regions: AsyncRegionJournal,
    survives: (commit: CommitBoundary) => boolean,
): boolean {
    for (const wrapper of graph.records) {
        const record = wrapper.kind === "recorded-v6-exact-compress" ? wrapper.record : wrapper
        if ("authoredKey" in record && record.authoredKey && !survives(record.commit)) return true
    }
    for (const stream of Object.values(graph.outputs.revisions)) {
        for (const revision of stream.revisions) {
            if ("authoredKey" in revision && revision.authoredKey && !survives(revision.commit)) return true
        }
    }
    for (const revisions of Object.values(regions)) {
        for (const revision of revisions) {
            if (revision.authoredKey && !survives(revision.commit)) return true
        }
    }
    return false
}

const inputObject = (value: unknown): value is Record<string, any> =>
    value !== null && typeof value === "object" && !Array.isArray(value)

function inputTokenCountFalls(
    input: object, replacement: object, counting: AppliedCallCounting, callKey?: string,
): boolean {
    const cacheKey = callKey === undefined ? undefined : `${counting.scope ?? ""}\0${callKey}`
    const counter = counting.counter
    const cached = cacheKey === undefined ? undefined : appliedCallTokenDecisions.get(cacheKey)?.get(counter.kind)
    if (cached !== undefined) return cached
    // Serialization surprises are shape failures, handled by the outer fail-safe.
    const full = JSON.stringify(input)
    const placeholdered = JSON.stringify(replacement)
    // CP-ctx-088 C3: the presented input must ALWAYS be strictly shorter serialized, and also
    // strictly smaller under a successful counter. The history check re-runs this helper with a
    // structural-characters counter; a token-only shrink would be restored there and re-hidden.
    let falls = placeholdered.length < full.length
    if (falls) {
        try {
            const before = counter.count(full)
            const after = counter.count(placeholdered)
            if (![before, after].every((value) => Number.isSafeInteger(value) && value >= 0)) throw new Error("Invalid input count")
            falls = after < before
        } catch {
            // A failed counter leaves the serialized-length decision alone; it is not memoized,
            // so a later render can retry the counter.
            try { counting.onDegradation?.() } catch { /* diagnostics cannot change the fallback */ }
            return true
        }
    }
    if (cacheKey !== undefined) {
        let decisions = appliedCallTokenDecisions.get(cacheKey)
        if (!decisions) appliedCallTokenDecisions.set(cacheKey, decisions = new Map())
        decisions.set(counter.kind, falls)
    }
    return falls
}

/** A copy only when the whole call qualifies; malformed/unfinished inputs remain stored bytes. */
export function withAppliedCallPlaceholders(
    part: DeepReadonly<ToolPart>,
    entry: AppliedCallEntry | undefined,
    counting: AppliedCallCounting,
    suppressedBlockIds: ReadonlySet<number> = new Set(),
    callKey?: string,
): ToolPart | null {
    try {
        if (!entry || part.type !== "tool" || part.state?.status !== "completed" || !inputObject(part.state.input)) return null
        const input = part.state.input
        if (part.tool === "compress") {
            if (!inputObject(input.content) || typeof input.content.summary !== "string" ||
                !Number.isSafeInteger(entry.compressBlockId) || entry.compressBlockId! < 1 ||
                suppressedBlockIds.has(entry.compressBlockId!)) return null
            // CP-ctx-088 C1: drop the summary; remove any raw `applied_as` first so the marker is
            // always the real block and always written last (a spread keeps an existing key's slot).
            const { summary: _omitted, ...contentWithoutSummary } = input.content
            const { applied_as: _raw, ...rest } = input
            const nextInput = {
                ...rest, content: contentWithoutSummary, applied_as: `b${entry.compressBlockId}`,
            }
            return inputTokenCountFalls(input, nextInput, counting, callKey)
                ? { ...part, state: { ...part.state, input: nextInput } } as ToolPart : null
        }
        if (part.tool !== "extract-distill" || !Array.isArray(input.targets) ||
            input.targets.length === 0 || entry.distillRevisionCount !== input.targets.length) return null
        for (const target of input.targets) {
            if (!inputObject(target) || typeof target.id !== "string" ||
                (target.distillation !== undefined && typeof target.distillation !== "string") ||
                (target.extractions !== undefined && (!Array.isArray(target.extractions) ||
                    target.extractions.some((span: unknown) => !inputObject(span) ||
                        typeof span.startString !== "string" || typeof span.endString !== "string")))) return null
            if (target.distillation?.trim() && !entry.distillProducts.some((text) => text.includes(target.distillation))) return null
        }
        let changed = false
        const targets = input.targets.map((target: Record<string, any>) => {
            if (typeof target.distillation !== "string" || !target.distillation.trim() ||
                target.distillation.length <= APPLIED_DISTILLATION_PLACEHOLDER.length) return target
            changed = true
            return { ...target, distillation: APPLIED_DISTILLATION_PLACEHOLDER }
        })
        if (!changed) return null
        const nextInput = { ...input, targets }
        return inputTokenCountFalls(input, nextInput, counting, callKey)
            ? { ...part, state: { ...part.state, input: nextInput } } as ToolPart : null
    } catch {
        return null
    }
}

/** Shared by the transform and /icm context; no host writes or journal mutation. */
export function applyAppliedCallPlaceholders(
    messages: WithParts[], index: AppliedCallIndex, suppressed: ReadonlySet<number>,
    counting: AppliedCallCounting,
    declare?: (ids: string[]) => void,
): { calls: number; fields: number; charsReplaced: number } {
    const totals = { calls: 0, fields: 0, charsReplaced: 0 }
    if (index.size === 0) return totals
    for (const message of messages) {
        message.parts = message.parts.map((part) => {
            if (part.type !== "tool" || (part.tool !== "compress" && part.tool !== "extract-distill")) return part
            const key = appliedCallKey(message.info.id, part.id, part.callID)
            const next = withAppliedCallPlaceholders(part, index.get(key), counting, suppressed, key)
            if (!next) return part
            totals.calls++
            // Diagnostic units: `fields` counts authored text fields left out, and `charsReplaced` their original
            // length. Neither is net shrink: the marker or stub shown instead, and any raw `applied_as`
            // dropped, are not subtracted. Projection and pricing use the serialized operands, not these.
            const before = part.state.input as any
            const after = next.state.input as any
            const values: string[] = part.tool === "compress" ? [before.content.summary] :
                before.targets.filter((target: any, i: number) => target.distillation !== after.targets[i].distillation)
                    .map((target: any) => target.distillation)
            totals.fields += values.length
            totals.charsReplaced += values.reduce((sum, text) => sum + text.length, 0)
            declare?.([part.id])
            return next
        })
    }
    return totals
}

/** Positive restoration candidates only; callers exclude messages already charged whole. */
export function* appliedCallInputRestorations(
    messages: readonly WithParts[], actual: AppliedCallIndex, counterfactual: AppliedCallIndex,
    excludedMessageIds: ReadonlySet<string>, counting: AppliedCallCounting,
    suppressed: ReadonlySet<number> = new Set(),
): Generator<{ message: WithParts; full: string; placeholdered: string }> {
    if (counterfactual.size === 0) return
    const seen = new Set<string>()
    for (const message of messages) {
        if (excludedMessageIds.has(message.info.id)) continue
        for (const part of message.parts) {
            if (part.type !== "tool") continue
            const key = appliedCallKey(message.info.id, part.id, part.callID)
            if (seen.has(key)) continue
            seen.add(key)
            const before = withAppliedCallPlaceholders(part, counterfactual.get(key), counting, undefined, key)
            if (!before || withAppliedCallPlaceholders(part, actual.get(key), counting, suppressed, key)) continue
            yield { message, full: JSON.stringify(part.state.input), placeholdered: JSON.stringify(before.state.input) }
        }
    }
}

/**
 * A journal state the §2.11 matrix makes unconstructible — e.g. an `extract-distill`
 * revision on a question form, which the matrix rejects and which §16 migration maps to
 * `legacy-opaque{form:"question"}` instead. Reaching one means persisted state is
 * malformed, and §2.9 requires ICM to fail closed rather than render a silent
 * empty/raw model-facing view.
 */
export class MalformedJournalError extends Error {
    constructor(message: string, readonly callID: string) {
        super(`${message} (callID ${callID})`)
        this.name = "MalformedJournalError"
    }
}

// --- Raw index --------------------------------------------------------------

/** Cost fix S3a: a 3.x policy read's mapped messages are immutable once sealed (S1's ownership rule;
 * the raw-freeze tests pin it), yet several consumers of one read each built their own raw index of
 * them (the history and population record decodes, compile, the tools). A sealed array's index is
 * built once and shared. Under the test preload every reuse is re-derived and compared, so a writer that
 * changes the index's structure (its message or tool order, membership or lookups) fails loudly; a
 * payload-only write inside a message is not detected by this guard (the raw-freeze tests cover those).
 * Unsealed arrays build fresh, as before. */
const sealedArrays = new WeakSet<readonly WithParts[]>()
const sealedIndexes = new WeakMap<readonly WithParts[], RawMessageIndex>()
const VERIFY_SEALED_INDEX = process.env.ICM_TEST_RAW_FREEZE === "1"
export function sealMessagesForIndex(messages: readonly WithParts[]): void { sealedArrays.add(messages) }
/** Test diagnostics: raw indexes built fresh, and reuses of a sealed array's index. */
const rawIndexCounts = { fresh: 0, shared: 0 }
export function rawIndexCountsForTests(): { fresh: number; shared: number } { return { ...rawIndexCounts } }

/** One fresh raw index per reconcile/request (AM-7); never a per-target whole-session rescan. */
export function buildRawMessageIndex(messages: readonly WithParts[]): RawMessageIndex {
    if (!sealedArrays.has(messages)) return buildRawMessageIndexFresh(messages)
    const known = sealedIndexes.get(messages)
    if (known) {
        if (VERIFY_SEALED_INDEX && !isDeepStrictEqual(known, buildRawMessageIndexFresh(messages)))
            throw new Error("ICM sealed raw index changed after it was shared (test guard): a writer reached the array, its messages or the index")
        rawIndexCounts.shared++
        return known
    }
    const built = buildRawMessageIndexFresh(messages)
    sealedIndexes.set(messages, built)
    return built
}

function buildRawMessageIndexFresh(messages: readonly WithParts[]): RawMessageIndex {
    rawIndexCounts.fresh++
    const orderedMessageIds: string[] = []
    const orderedToolCallIds: string[] = []
    const messagesById = new Map<string, DeepReadonly<WithParts>>()
    const messageIndexById = new Map<string, number>()
    const toolRankByCallId = new Map<string, number>()
    const partsByMessageId = new Map<string, { orderedIds: string[]; ids: Set<string>; toolPairs: Set<string> }>()
    const toolsByCallId = new Map<
        string,
        {
            parentMessageId: string
            messageIndex: number
            partIndex: number
            partId: string
            tool: string
            status: unknown
        }
    >()
    const duplicateToolCallIds = new Set<string>()
    const duplicateMessageIds = new Set<string>()

    for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
        const msg = messages[messageIndex]
        const id = msg.info.id
        orderedMessageIds.push(id)
        if (messagesById.has(id)) duplicateMessageIds.add(id)
        messagesById.set(id, msg as DeepReadonly<WithParts>)
        // Match the incumbent last-message-wins lookup; candidates reject ambiguity separately.
        messageIndexById.set(id, messageIndex)

        const parts = Array.isArray(msg.parts) ? msg.parts : []
        const indexedParts = { orderedIds: [] as string[], ids: new Set<string>(), toolPairs: new Set<string>() }
        partsByMessageId.set(id, indexedParts)
        for (let partIndex = 0; partIndex < parts.length; partIndex++) {
            const part = parts[partIndex]
            if (part) {
                indexedParts.orderedIds.push(part.id)
                indexedParts.ids.add(part.id)
                if (part.type === "tool") indexedParts.toolPairs.add(JSON.stringify([part.id, part.callID]))
            }
            if (part?.type !== "tool") continue
            const callID = (part as ToolPart).callID
            if (!callID) continue
            // First occurrence wins: a callID identifies one tool call, and a duplicate
            // would be host corruption rather than a second addressable occurrence.
            if (!toolsByCallId.has(callID)) {
                toolRankByCallId.set(callID, orderedToolCallIds.length)
                orderedToolCallIds.push(callID)
                toolsByCallId.set(callID, {
                    parentMessageId: id,
                    messageIndex,
                    partIndex,
                    partId: part.id,
                    tool: part.tool,
                    status: part.state?.status,
                })
            } else {
                duplicateToolCallIds.add(callID)
            }
        }
    }

    return {
        orderedMessageIds,
        orderedToolCallIds,
        messagesById,
        messageIndexById,
        toolRankByCallId,
        partsByMessageId,
        toolsByCallId,
        duplicateToolCallIds,
        duplicateMessageIds,
    }
}

// --- Identity resolution (AM-2) ---------------------------------------------

function classifyForm(tool: string, status: string): { family: "ordinary" | "question" | "edit" | "write" } {
    tool = hostToolView(tool, undefined).tool
    if (tool === "question") return { family: "question" }
    if (tool === "edit") return { family: "edit" }
    if (tool === "write") return { family: "write" }
    return { family: "ordinary" }
}

/**
 * Validates parent, part, callID, part position, status and form from one fresh raw index.
 * Returns `absent` DIRECTLY when any required host object is missing — it never fabricates
 * a parent or part to satisfy a caller (AM-2).
 */
export function resolveTargetIdentity(raw: RawMessageIndex, callID: string): TargetIdentityResolution {
    const located = raw.toolsByCallId.get(callID)
    if (!located) return { kind: "absent", callID, reason: "missing-target" }

    const rawParent = raw.messagesById.get(located.parentMessageId)
    if (!rawParent) return { kind: "absent", callID, reason: "missing-parent" }

    const parts = (rawParent.parts ?? []) as readonly DeepReadonly<ToolPart>[]
    const rawPart = parts[located.partIndex]
    // Every stored identity is checked, not just the slot: a function whose job is to fail
    // closed on malformed/mutated raw state must not accept a part that merely occupies the
    // right index. `rawPart.id !== located.partId` is the discriminating case — the address
    // returned below carries the INDEXED part id, so accepting a mismatch would hand callers
    // a stale identity alongside a live part.
    if (
        !rawPart ||
        rawPart.type !== "tool" ||
        rawPart.callID !== callID ||
        rawPart.id !== located.partId
    ) {
        return { kind: "absent", callID, reason: "missing-part" }
    }

    const address: TargetAddress = {
        callID,
        parentMessageId: located.parentMessageId,
        partId: located.partId,
    }
    const base = {
        ...address,
        messageCreatedAt: rawParent.info?.time?.created ?? 0,
        partIndex: located.partIndex,
        tool: rawPart.tool,
        rawParent,
        rawPart,
    }

    const status = rawPart.state?.status
    const { family } = classifyForm(rawPart.tool, status as string)

    if (status === "completed" || status === "error") {
        return {
            kind: "present",
            target: {
                ...base,
                kind: "terminal",
                form: `${family}-${status}` as TerminalToolForm,
                status,
            },
        }
    }

    return {
        kind: "present",
        target: {
            ...base,
            kind: "nonterminal",
            family,
            status: status === "pending" || status === "running" ? status : "unknown",
        },
    }
}

// --- Commit survival (RJ-2 / RJ-3 / CB-5) -----------------------------------

/**
 * RJ-3: survival is RAW OpenCode survival, checked BEFORE ICM's own overlays — a flat
 * cache is never survival authority (F-55).
 *
 * CB-5: part-level survival is boundary-specific. A `tool-call` boundary requires its
 * exact part, so part-level cleanup invalidates the commit even when the message object
 * survives; a `request-tail` boundary additionally requires the same authoring-message
 * part sequence through the same last part.
 */
export function commitSurvives(
    commit: CommitBoundary,
    raw: RawMessageIndex,
    fingerprintOrderedPartIds: (partIds: readonly string[]) => string,
): boolean {
    switch (commit.kind) {
        // D-D: always-surviving. A migrated legacy record has no per-block commit proof,
        // so it can never be exact-undone and must never be skipped by replay (CJ-8).
        case "legacy-unanchored":
            return true

        case "legacy-message":
            return raw.messagesById.has(commit.messageId)

        case "tool-call": {
            const msg = raw.messagesById.get(commit.messageId)
            if (!msg) return false
            // The boundary stores BOTH identities, so both are required. A part id alone may
            // be unique in valid host history, but survival is exactly the check that must
            // hold under malformed or mutated state.
            return (msg.parts ?? []).some(
                (p) =>
                    p.type === "tool" &&
                    p.id === commit.partId &&
                    (p as DeepReadonly<ToolPart>).callID === commit.callId,
            )
        }

        case "after-part": {
            const msg = raw.messagesById.get(commit.messageId)
            if (!msg) return false
            return (msg.parts ?? []).some((p) => p.id === commit.partId)
        }

        case "request-tail": {
            const msg = raw.messagesById.get(commit.messageId)
            if (!msg) return false
            const parts = msg.parts ?? []
            const tail = parts[commit.tailPartIndex]
            if (!tail || tail.id !== commit.tailPartId) return false
            const through = parts.slice(0, commit.tailPartIndex + 1).map((p) => p.id)
            return fingerprintOrderedPartIds(through) === commit.orderedPartIdsFingerprint
        }
    }
}

/** RJ-2: the active revision is the LATEST whose commit survives post-cleanup raw; else raw. */
export function selectSurvivingRevision(
    revisions: readonly ToolRevision[] | undefined,
    raw: RawMessageIndex,
    fingerprintOrderedPartIds: (partIds: readonly string[]) => string,
): ToolRevision | null {
    if (!revisions?.length) return null
    for (let i = revisions.length - 1; i >= 0; i--) {
        if (commitSurvives(revisions[i].commit, raw, fingerprintOrderedPartIds)) return revisions[i]
    }
    return null
}

// --- Canonical part construction (AM-1 / AM-4) ------------------------------

function cloneToolPart(part: DeepReadonly<ToolPart>): ToolPart {
    return structuredClone(part) as ToolPart
}

function withOutput(part: DeepReadonly<ToolPart>, output: string): CanonicalToolPart {
    const next = cloneToolPart(part)
    if (next.state.status === "completed") next.state.output = output
    return next as CanonicalToolPart
}

/** v3 parity: `removeManagedToolInputs` scrubs only when `input.questions` is defined. */
function withScrubbedQuestions(part: DeepReadonly<ToolPart>): CanonicalToolPart {
    const next = cloneToolPart(part)
    const input = next.state.input as Record<string, unknown> | undefined
    if (input && input.questions !== undefined) input.questions = REMOVED_QUESTION_INPUT_REPLACEMENT
    return next as CanonicalToolPart
}

/** v3 parity: `removeManagedToolErrors` replaces EVERY string-valued input key. */
function withScrubbedErrorInputs(part: DeepReadonly<ToolPart>): CanonicalToolPart {
    const next = cloneToolPart(part)
    const input = next.state.input as Record<string, unknown> | undefined
    if (input && typeof input === "object") {
        for (const key of Object.keys(input)) {
            if (typeof input[key] === "string") input[key] = REMOVED_TOOL_ERROR_INPUT_REPLACEMENT
        }
    }
    return next as CanonicalToolPart
}

function activePruneRepr(form: TerminalToolForm): ActivePruneRepr | null {
    switch (form) {
        case "ordinary-completed":
            return { kind: "ordinary-stub", form, text: REMOVED_TOOL_OUTPUT_REPLACEMENT }
        case "question-completed":
            return { kind: "question-input-scrub", form, retained: "host-output" }
        case "question-error":
            return { kind: "question-error-input-scrub", form, retained: "host-error-or-interrupted-output" }
        case "ordinary-error":
            return { kind: "error-input-scrub", form, retained: "host-error-or-interrupted-output" }
        default:
            return null // edit/write → full-part removal, not a live body
    }
}

// --- Materialization (AM-3 / AM-5) ------------------------------------------

/**
 * AM-5 precedence, top-down:
 *   absent → compressed-parent → other external bodyless → nonterminal
 *          → legacy opaque → latest surviving prune / extract-distill → raw terminal.
 *
 * Compression visibility resolves BEFORE body operations: a retained parent receives its
 * selected output revision, while an omitted parent is bodyless even though host storage
 * still holds it.
 */
export function materializeActiveOutput(input: {
    identity: TargetIdentityResolution
    journal: readonly ToolRevision[] | undefined
    snapshot: Pick<
        MaterializationSnapshot,
        "raw" | "compressionView" | "withholdingView" | "nativeCompactionView"
    >
    fingerprintOrderedPartIds: (partIds: readonly string[]) => string
}): ActiveOutput {
    const { identity, journal, snapshot, fingerprintOrderedPartIds } = input

    if (identity.kind === "absent") {
        return { kind: "absent", callID: identity.callID, reason: identity.reason }
    }

    const target: ResolvedTargetIdentity = identity.target
    const address: TargetAddress = {
        callID: target.callID,
        parentMessageId: target.parentMessageId,
        partId: target.partId,
    }

    return renderActiveOutputForTarget(
        target,
        address,
        () => {
            // Post-audit correction — deliberately NOT `?.representation ?? null`. That form
            // coalesces TWO structurally different cases into one `null`: no surviving revision
            // at all (the genuine raw-terminal sentinel), and a surviving revision whose OWN
            // `representation` field is runtime-`undefined` despite `ToolRevision.representation`
            // being typed as required (malformed live state — a defect this layer cannot itself
            // cause, but must not paper over either). Collapsing the second case into `null`
            // made a malformed revision silently render as `raw-terminal`, exposing raw content
            // `renderActiveOutputForTarget` should instead have failed closed on. The ternary
            // below preserves the distinction: only a genuinely absent revision becomes the
            // `null` sentinel; an existing-but-malformed revision's `representation` passes
            // through UNCOERCED (`undefined`, not `null`), so `representation === null` below is
            // false for it and it reaches `repr.kind`, which throws — exactly the failure mode
            // pre-extraction code had via `revision.representation.kind` on `undefined`.
            const revision = selectSurvivingRevision(journal, snapshot.raw, fingerprintOrderedPartIds)
            return revision ? revision.representation : null
        },
        snapshot,
    )
}

/**
 * CP-ctx-054 Addendum 1 Rev3, Lane 5 (§3.9 C2) — the ONE shared representation renderer, split
 * out of `materializeActiveOutput` UNCHANGED IN BEHAVIOR (every branch below is the prior
 * function body, moved rather than rewritten — see `materializeActiveOutput`'s own call site
 * immediately above, which is now a two-line resolve-then-render). It owns everything AFTER a
 * target's identity is resolved: the AM-5 bodyless/nonterminal precedence prefix — "compressed-
 * parent → other external bodyless → nonterminal" (`absent` itself stays in the caller, since it
 * needs no `target`/`address` at all) — and then either the raw-terminal fallback or the §2.11
 * representation switch (`legacy-opaque` / `extract-distill` / `prune`).
 *
 * `resolveRepresentation` is LAZY — a thunk, not an already-computed value — and this is a
 * correctness requirement, not a style preference (integration-review correction). The original,
 * pre-extraction `materializeActiveOutput` called `selectSurvivingRevision` TEXTUALLY AFTER the
 * bodyless/nonterminal checks, so a bodyless/nonterminal target never caused the journal to be
 * walked at all. An eager `representation: ToolRepresentation | null` parameter silently
 * inverted that: the caller had to compute it BEFORE calling this function, so the selection
 * work — and, for the candidate stream path specifically, `selectCandidateActiveRevision`'s own
 * `validateToolRevisionStreamShape` call, which can THROW on a malformed stream — ran even for an
 * occurrence that would turn out to be compressed/withheld/nonterminal. A malformed stream on an
 * occurrence that is ALSO currently bodyless for an unrelated reason would then throw instead of
 * correctly resolving `external-bodyless`/`nonterminal`. Calling `resolveRepresentation()` only
 * at the point immediately below — exactly where `selectSurvivingRevision` was called in the
 * original body — restores that precedence exactly, for BOTH callers: the live array-journal path
 * selects it via `selectSurvivingRevision` (now inside the thunk passed from
 * `materializeActiveOutput` above); the candidate stream path
 * (`../state/output-authority-candidate-render.ts#selectCandidateActiveRevision`) selects it by
 * walking a `ToolRevisionStream` from its `renderFrom` floor, also inside a thunk. Because the
 * bodyless/nonterminal checks run BEFORE the thunk is ever invoked, a migration barrier (or any
 * other candidate-stream revision, or a malformed stream) can never grant body reach — or fail
 * closed — over an occurrence AM-5 would otherwise keep bodyless: the precedence is structural,
 * not a convention the candidate caller has to remember to honor.
 *
 * `null` IS THE SOLE RAW SENTINEL (post-audit correction). The representation check below tests
 * `representation === null`, never a bare falsy check. `null` means "the thunk found no
 * surviving revision at all" — both callers' thunks emit it ONLY for that genuine case (see
 * `materializeActiveOutput`'s own thunk above, and
 * `output-authority-candidate-render.ts#materializeActiveOutputFromCandidateStream`'s, which
 * already returns its selection's `representation` uncoerced on the `"representation"` arm). A
 * runtime `undefined` — a malformed live `ToolRevision`/stream row whose `representation` field
 * violates its own required type — is NOT `null` and must not be treated as one: it is meant to
 * reach the representation switch below and throw at `repr.kind`, exactly as direct
 * `revision.representation.kind` access did before this renderer was extracted. A falsy check
 * (`!representation`) would silently treat that malformed `undefined` the same as a genuine
 * absence and expose raw content instead of failing closed.
 */
export function renderActiveOutputForTarget(
    target: ResolvedTargetIdentity,
    address: TargetAddress,
    resolveRepresentation: () => ToolRepresentation | null,
    snapshot: Pick<MaterializationSnapshot, "compressionView" | "withholdingView" | "nativeCompactionView">,
): ActiveOutput {
    const bodyless = externalBodylessReason(target, snapshot)
    if (bodyless) return { kind: "external-bodyless", address, reason: bodyless }

    if (target.kind === "nonterminal") {
        return { kind: "nonterminal", address, status: target.status }
    }

    const representation = resolveRepresentation()

    // Post-audit correction — `=== null`, not a falsy check. See this function's own doc
    // comment ("`null` IS THE SOLE RAW SENTINEL") for why a runtime `undefined` must NOT take
    // this branch.
    if (representation === null) {
        return {
            kind: "raw-terminal",
            source: "raw",
            form: target.form,
            address,
            canonicalPart: target.rawPart as CanonicalToolPart,
        }
    }

    const repr = representation
    admitRepresentationForTarget(target, repr)

    if (repr.kind === "legacy-opaque") {
        if (repr.form === "question") {
            const canonicalPart =
                repr.questionInput === "scrubbed"
                    ? withOutput(withScrubbedQuestions(target.rawPart), repr.text)
                    : withOutput(target.rawPart, repr.text)
            return {
                kind: "legacy-opaque-question",
                address,
                form: "question",
                text: repr.text,
                questionInput: repr.questionInput,
                canonicalPart,
            }
        }
        return {
            kind: "legacy-opaque-edit-write",
            address,
            form: repr.form,
            text: repr.text,
            canonicalPart: withOutput(target.rawPart, repr.text),
        }
    }

    if (repr.kind === "extract-distill") {
        return {
            kind: "journal-body",
            source: "extract-distill",
            form: "ordinary-completed",
            address,
            text: repr.text,
            canonicalPart: withOutput(target.rawPart, repr.text),
        }
    }

    // repr.kind === "prune"
    const pruneRepr = activePruneRepr(target.form)
    if (!pruneRepr) {
        // edit/write, completed or error: v3 removed the WHOLE part, at any status. The
        // address is retained so the occurrence stays journal-addressable for idempotence
        // and compress identity, but no live part is exposed (AM-1).
        return {
            kind: "journal-part-removed",
            source: "prune",
            address,
            form: target.form as "edit-completed" | "edit-error" | "write-completed" | "write-error",
        }
    }

    const canonicalPart =
        pruneRepr.kind === "ordinary-stub"
            ? withOutput(target.rawPart, REMOVED_TOOL_OUTPUT_REPLACEMENT)
            : pruneRepr.kind === "question-input-scrub"
              ? withScrubbedQuestions(target.rawPart)
              : withScrubbedErrorInputs(target.rawPart)

    return { kind: "journal-prune", source: "prune", address, representation: pruneRepr, canonicalPart }
}

/** The precedence step of `renderActiveOutputForTarget` that answers bodyless: compression first,
 * then withholding, storage-only and native compaction. Exported so the candidate resolver's
 * whole-snapshot admission takes the same step (cost fix D3, review B1). */
export function externalBodylessReason(
    target: ResolvedTargetIdentity,
    snapshot: Pick<MaterializationSnapshot, "compressionView" | "withholdingView" | "nativeCompactionView">,
): ExternalBodylessReason | undefined {
    const { compressionView, withholdingView, nativeCompactionView } = snapshot
    if (
        compressionView.omittedMessageIds.has(target.parentMessageId) ||
        compressionView.compressedParentCallIds.has(target.callID)
    ) return "compressed-parent"
    if (withholdingView.withheldCallIds.has(target.callID)) return "overflow-withheld"
    if (withholdingView.storageOnlyCallIds.has(target.callID)) return "storage-only"
    if (nativeCompactionView.compactedCallIds.has(target.callID)) return "native-compacted"
    return undefined
}

/**
 * The checks a selected representation must pass against its target's CURRENT raw form, before
 * any canonical part is built. They throw `MalformedJournalError` exactly where the renderer
 * does, because the renderer calls this function; the candidate resolver's whole-snapshot
 * admission calls it too, so a snapshot the eager table refuses is refused before any lazy
 * answer (cost fix D3, review B1).
 */
export function admitRepresentationForTarget(target: ResolvedTerminalTarget, repr: ToolRepresentation): void {
    if (repr.kind === "legacy-opaque") {
        // §16 creates a legacy-opaque baseline ONLY for a v3 replacement that was genuinely
        // visible, which required `status === "completed"` and a matching tool family. A
        // revision whose form disagrees with the live target is malformed persisted state,
        // and only this layer can see both the revision and fresh host form/status — loader
        // schema validation cannot cross-check them (§2.9).
        const expectedForm =
            repr.form === "question"
                ? "question-completed"
                : repr.form === "edit"
                  ? "edit-completed"
                  : "write-completed"
        if (target.form !== expectedForm) {
            throw new MalformedJournalError(
                `legacy-opaque{form:"${repr.form}"} revision on target form "${target.form}"; ` +
                    `§16 creates it only on "${expectedForm}"`,
                target.callID,
            )
        }
        if (repr.form === "question" && repr.questionInput !== "raw" && repr.questionInput !== "scrubbed") {
            throw new MalformedJournalError(
                `legacy-opaque question carries questionInput "${String(repr.questionInput)}"; ` +
                    `§2.3 permits only "raw" or "scrubbed"`,
                target.callID,
            )
        }
        return
    }
    if (repr.kind === "extract-distill" && target.form !== "ordinary-completed") {
        throw new MalformedJournalError(
            `extract-distill revision on form "${target.form}"; §2.11 permits it only on ordinary-completed`,
            target.callID,
        )
    }
}

/** Selective affected closure (AM-7): materialize only the targeted calls. */
export function materializeActiveTable(
    snapshot: MaterializationSnapshot,
    fingerprintOrderedPartIds: (partIds: readonly string[]) => string,
): ActiveRepresentationTable {
    const table = new Map<string, ActiveOutput>()
    for (const callID of snapshot.targetCallIds) {
        table.set(
            callID,
            materializeActiveOutput({
                identity: resolveTargetIdentity(snapshot.raw, callID),
                journal: (snapshot.journal as ToolRevisionJournal)[callID],
                snapshot,
                fingerprintOrderedPartIds,
            }),
        )
    }
    return table
}

// --- §2.11 operation matrix (TOTAL and SINGLE-VALUED) -----------------------

/**
 * The ONE normative resolver for tool-output operations. Result templates, valuation,
 * stats and commit-time revalidation all consume this single enum — never a second
 * opinion, and never a claim that "all tools are applicable" (§4.15).
 *
 * Domain: tool-output occurrences. An occurrence outside that domain — a compressed
 * block (CP-033), an async Task callback (CP-040), a genuine user-authored message
 * (CP-037) — is OUTSIDE this resolver, not rejected by it; a sibling matrix may be added
 * for such a class under the same single authority (RA-1/RA-3, DD-57/DD-62).
 */
export function classifyOperation(active: ActiveOutput, op: MatrixOperation): OperationClassification {
    if ("canonicalPart" in active && !toolBodyEditable(active.canonicalPart)) return { kind: "reject", reason: "bodyless" }
    switch (active.kind) {
        // 1. Target absent.
        case "absent":
            return { kind: "reject", reason: "target-absent" }

        // 2. Storage-only / native-compacted / ICM-withheld: no live body. No idempotent
        //    caveat — there is nothing to be idempotent about.
        case "external-bodyless":
            return { kind: "reject", reason: "bodyless" }

        // 3. Nonterminal is a hard stability blocker (CQ-9), revalidated before apply.
        case "nonterminal":
            return { kind: "reject", reason: "nonterminal" }

        // 4. Migrated visible replacement: always-preserved, never re-manageable.
        case "legacy-opaque-edit-write":
        case "legacy-opaque-question":
            return { kind: "reject", reason: "legacy-opaque" }

        // 5. Active prune. A normal prune stub is an explicit ACTIVE representation, not
        //    storage-only — this tier precedes the raw-form rows.
        case "journal-prune":
            if (op === "prune") return { kind: "idempotent" }
            switch (active.representation.kind) {
                case "ordinary-stub":
                    return { kind: "reject", reason: "no-body" }
                case "question-input-scrub":
                case "question-error-input-scrub":
                    return { kind: "reject", reason: "question-form" }
                case "error-input-scrub":
                    return { kind: "reject", reason: "error-form" }
            }
            // falls through (the closed representation union returns in every valid arm)

        case "journal-part-removed":
            return op === "prune"
                ? { kind: "idempotent" }
                : { kind: "reject", reason: "full-part-removed" }

        // 6a. Active extract-distill body (ordinary completed only).
        case "journal-body":
            return op === "prune"
                ? { kind: "supported", transform: "stub" } // new prune revision; deletes the active replacement at commit
                : { kind: "supported", transform: "replacement" } // re-distill from the ACTIVE text

        // 6b. Unmanaged raw terminal, by form.
        case "raw-terminal":
            switch (active.form) {
                case "ordinary-completed":
                    return op === "prune"
                        ? { kind: "supported", transform: "stub" }
                        : { kind: "supported", transform: "replacement" }
                case "ordinary-error":
                    return op === "prune"
                        ? { kind: "supported", transform: "input-scrub" }
                        : { kind: "reject", reason: "error-form" }
                case "question-completed":
                    return op === "prune"
                        ? { kind: "supported", transform: "input-scrub" }
                        : { kind: "reject", reason: "question-form" }
                case "question-error":
                    return op === "prune"
                        ? { kind: "supported", transform: "input-scrub" }
                        : { kind: "reject", reason: "error-form" }
                case "edit-completed":
                case "edit-error":
                case "write-completed":
                case "write-error":
                    return op === "prune"
                        ? { kind: "supported", transform: "full-part-removal" }
                        : { kind: "reject", reason: "edit-write-invisible" }
            }
    }
}

/**
 * The canonical VISIBLE body — what the model currently sees for this occurrence. NEVER
 * host raw, and never request-presentation bytes such as the trailing `<icm-id>` tag
 * (AM-4). `null` means the variant exposes no live body at all.
 *
 * This is representation-level and says nothing about whether an operation is legal: for
 * an active ordinary prune it truthfully returns the STUB. Callers wanting "the body I may
 * refine" want `getManageableBody`, which is gated on the matrix.
 */
export function getCanonicalBody(active: ActiveOutput): string | null {
    switch (active.kind) {
        case "journal-body":
            return active.text
        case "legacy-opaque-edit-write":
        case "legacy-opaque-question":
            return active.text
        case "raw-terminal": {
            const state = active.canonicalPart.state
            return state.status === "completed" ? state.output : null
        }
        case "journal-prune": {
            const state = active.canonicalPart.state
            return state.status === "completed" ? state.output : null
        }
        default:
            return null
    }
}

/**
 * The body an operation may act on — the boundary-match source for `extract-distill`.
 * Returns `null` unless the §2.11 matrix reports the operation `supported` on this
 * occurrence, so an ordinary prune stub cannot be handed to a re-distill as if it were
 * refinable content.
 *
 * The operation parameter is the point: making the precondition part of the signature
 * turns "call `classifyOperation` first" from a convention into something a caller cannot
 * skip.
 */
export function getManageableBody(active: ActiveOutput, op: MatrixOperation): string | null {
    return classifyOperation(active, op).kind === "supported" ? getCanonicalBody(active) : null
}

/** Short human/agent-facing description used by result and list feedback (§4.15). */
export function describeActiveOutput(active: ActiveOutput): string {
    switch (active.kind) {
        case "absent":
            return "no longer in the transcript"
        case "external-bodyless":
            switch (active.reason) {
                case "compressed-parent":
                    return "inside a compressed block"
                case "overflow-withheld":
                    return "withheld by overflow protection"
                case "storage-only":
                    return "storage-only — no live body"
                case "native-compacted":
                    return "cleared by the host — no live body"
            }
            // falls through (the closed bodyless-reason union returns in every valid arm)
        case "nonterminal":
            return `still ${active.status}`
        case "legacy-opaque-edit-write":
            return `migrated ${active.form} replacement — not further refinable`
        case "legacy-opaque-question":
            return "migrated question replacement — not further refinable"
        case "journal-prune":
            return active.representation.kind === "ordinary-stub" ? "already a stub" : "inputs already scrubbed"
        case "journal-part-removed":
            return "part already removed"
        case "journal-body":
            return "refined by extract-distill"
        case "raw-terminal":
            return "unmanaged"
    }
}

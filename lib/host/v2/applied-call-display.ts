import type { ToolPart } from "@opencode-ai/sdk/v2"
import type { DeepReadonly } from "../../state/types"
import type { OverflowTokenCounter } from "../../token-utils"
import type { AppliedCallEntry } from "../../messages/active-representation"
import { appliedCompressNote } from "../../messages/applied-call-note"
import type { CoreRecord, CoreRecordView, CoreView } from "./records/types"

/**
 * CP-ctx-090 — how ICM 3.x presents a deliberately applied `compress` call: its input as `{}` and
 * its result as the note `messages/applied-call-note.ts` writes. Extract-distill and ICM 2.x keep
 * the shared presenter in `messages/active-representation.ts`.
 *
 * The two Core records a qualifying call gets are one unit: `applied-calls.ts` plans, writes, keeps
 * and retires them per call, never per field.
 */
export type CallKey = string
export const callKey = (messageID: string, callID: string): CallKey => `${messageID}\0${callID}`
export const fieldOf = (record: CoreRecord | undefined): "tool.input" | "tool.output" | undefined =>
    record?.kind === "replace" && (record.field === "tool.input" || record.field === "tool.output") ? record.field : undefined
export const isAppliedEntry = (entry: CoreRecordView): boolean => (entry.meta as any)?.kind === "applied-call"
export const isAppliedRecord = (record: CoreRecord): boolean => (record.meta as any)?.kind === "applied-call"
const recordCallKey = (record: CoreRecord | undefined): CallKey | undefined =>
    record && (record.kind === "replace" || record.kind === "dropItem") && "callID" in record.target &&
        typeof record.target.callID === "string"
        ? callKey(record.target.messageID, record.target.callID)
        : undefined
export const entryCallKey = (entry: CoreRecordView): CallKey | undefined => recordCallKey(entry.record)
export const coreRecordCallKey = recordCallKey

/** The presented pair for one qualifying call, with the basis its shrink was proved on. */
export interface AppliedCompressDisplay {
    readonly input: Readonly<Record<string, never>>
    readonly output: string
    readonly basis: "token" | "character"
}

const object = (value: unknown): value is Record<string, any> =>
    value !== null && typeof value === "object" && !Array.isArray(value)

/**
 * C4: the call's T display, or undefined when it does not qualify. `admitted` holds the blocks whose
 * application was deliberate (see `admittedCompressBlocks`). A failed count leaves the character
 * decision, reported as `basis: "character"`; it is never memoized here.
 */
export function presentAppliedCompress(
    part: DeepReadonly<ToolPart>,
    entry: AppliedCallEntry | undefined,
    counter: OverflowTokenCounter,
    suppressed: ReadonlySet<number>,
    admitted: ReadonlySet<number>,
): AppliedCompressDisplay | undefined {
    try {
        if (!entry || part.type !== "tool" || part.tool !== "compress" || part.state?.status !== "completed") return
        const input = part.state.input, output = part.state.output
        if (!object(input) || !object(input.content) || typeof input.content.summary !== "string" || typeof output !== "string") return
        const block = entry.compressBlockId
        if (!Number.isSafeInteger(block) || block! < 1 || suppressed.has(block!) || !admitted.has(block!)) return
        const note = appliedCompressNote(input, block!)
        if (!note) return
        const stored = JSON.stringify(input)
        if (!(stored.length + output.length > 2 + note.length)) return
        try {
            const counts = [counter.count(stored), counter.count(output), counter.count("{}"), counter.count(note)]
            if (!counts.every((value) => Number.isSafeInteger(value) && value >= 0)) throw new Error("Invalid count")
            return counts[2] + counts[3] < counts[0] + counts[1] ? { input: {}, output: note, basis: "token" } : undefined
        } catch {
            return { input: {}, output: note, basis: "character" }
        }
    } catch {
        return
    }
}

const DELIBERATE = new Set(["tool-call", "operator", "import"])
const NOT_MANAGEMENT = new Set(["applied-call", "withholding"])
/** D4's one test of what a record proves: a management record is anything but applied-call display
 * upkeep and overflow withholding (including a withholding rebind). Used by the durable admission rule
 * below and by an application's pending census (`applicationOwnership`), so both read a commit alike. */
export const isManagementMeta = (meta: unknown): boolean => !NOT_MANAGEMENT.has((meta as any)?.kind)

/**
 * C4 deliberate admission. A block is admitted when the Core commit that created it was authored by
 * an `execute-management` call, the operator or a v1 import, or when a later commit with one of those
 * authors created a management record (anything but applied-call and withholding records): a later
 * deliberate application. Overflow protection's tier zero commits as `preparation`, so a block it
 * creates waits for the next deliberate application (CP-ctx-090 D4). `pending` adds the application
 * being planned: its new blocks, and, when it is deliberate, every earlier block. The caller sets
 * `deliberate` only for a deliberate author whose change creates a management record, as the durable
 * rule requires: an execute whose queue all dropped, or display-only upkeep, admits nothing.
 */
export function admittedCompressBlocks(
    view: Pick<CoreView, "records" | "commits">,
    pending?: { readonly blocks: Iterable<number>; readonly deliberate: boolean },
): Set<number> {
    const authors = new Map(view.commits.map((commit) => [commit.revision, commit.authorKind] as const))
    const managed = new Set(view.records.filter((entry) => isManagementMeta(entry.meta)).map((entry) => entry.createdSeq))
    let latest = -Infinity
    for (const commit of view.commits)
        if (DELIBERATE.has(commit.authorKind) && managed.has(commit.revision)) latest = Math.max(latest, commit.revision)
    if (pending?.deliberate) latest = Infinity
    const admitted = new Set<number>()
    for (const entry of view.records) {
        const meta = entry.meta as any
        if (entry.kind !== "carrier" || (meta?.kind !== "exact-compress" && meta?.kind !== "legacy-compress")) continue
        if (!Number.isSafeInteger(meta.blockId)) continue
        if (DELIBERATE.has(authors.get(entry.createdSeq) ?? "") || latest > entry.createdSeq) admitted.add(meta.blockId)
    }
    if (pending?.deliberate) for (const block of pending.blocks) admitted.add(block)
    return admitted
}

export type AppliedField = "tool.input" | "tool.output"
const BOTH: ReadonlySet<AppliedField> = new Set<AppliedField>(["tool.input", "tool.output"])
/** The call fields a non-text record writes: a replacement its own field, a `dropItem` both. */
const writtenFields = (record: CoreRecord): readonly AppliedField[] =>
    record.kind === "dropItem" ? [...BOTH] : fieldOf(record) ? [fieldOf(record)!] : []
/**
 * C5 rule 5 — the fields a call's applied-call display occupies. A compress call's display is one
 * unit, its input and result together (`{}` beside anything but its note, or the note beside anything
 * but `{}`, is a mixed display); an extract-distill call's is its input alone, so an ordinary record on
 * its result (a prune, a withholding) leaves its placeholder as CP-ctx-077 always did. `history` adds
 * the fields of the call's existing applied-call records (a result record means a compress pair).
 */
export function displayFields(tool: string | undefined, history: Iterable<AppliedField> = []): ReadonlySet<AppliedField> {
    const fields = new Set<AppliedField>(history)
    if (tool === "compress" || fields.has("tool.output")) return BOTH
    fields.add("tool.input")
    return fields
}
const overlaps = (a: ReadonlySet<AppliedField> | undefined, b: ReadonlySet<AppliedField>) =>
    !!a && [...a].some((field) => b.has(field))

/**
 * C5 rule 5 — what other owners hold, read from the unfiltered view. `calls` maps each call to the
 * fields a live record that is not applied-call metadata replaces or drops. `rows` are the rows a
 * body-less such record targets (every call there counts as held). `pinned` are the applied-call
 * records such a record supersedes, with every applied-call record those supersede in turn: ICM never
 * retires them, since Core's closure would retire the dependent record with them.
 */
export interface Holdings {
    readonly calls: ReadonlyMap<CallKey, ReadonlySet<AppliedField>>
    readonly rows: ReadonlySet<string>
    readonly pinned: ReadonlySet<string>
}
export function heldCalls(view: Pick<CoreView, "records">): Holdings {
    const calls = new Map<CallKey, Set<AppliedField>>(), rows = new Set<string>(), pinned = new Set<string>()
    const hold = (key: CallKey, fields: Iterable<AppliedField>) => {
        const set = calls.get(key) ?? new Set<AppliedField>()
        for (const field of fields) set.add(field)
        calls.set(key, set)
    }
    const applied = new Map(view.records.filter(isAppliedEntry).map((entry) => [entry.id, entry] as const))
    const pin = (id: string) => {
        const target = applied.get(id)
        if (!target || pinned.has(id)) return
        pinned.add(id)
        const key = entryCallKey(target)
        if (key) hold(key, target.record ? writtenFields(target.record) : BOTH)
        else for (const row of target.targets) rows.add(row)
        for (const older of target.supersedes) pin(older)
    }
    // Core's closure follows superseder chains through retired records too (validate.ts `closure`), so a
    // live record pins every applied-call record reached down its chain of non-applied-call predecessors,
    // retired ones included.
    const byID = new Map(view.records.map((entry) => [entry.id, entry] as const))
    const walked = new Set<string>()
    const walk = (entry: CoreRecordView) => {
        for (const id of entry.supersedes) {
            if (applied.has(id)) { pin(id); continue }
            const older = byID.get(id)
            if (older && !walked.has(id)) { walked.add(id); walk(older) }
        }
    }
    for (const entry of view.records) {
        if (entry.retired || isAppliedEntry(entry)) continue
        walk(entry)
        if (entry.masked || (entry.kind !== "replace" && entry.kind !== "dropItem")) continue
        if (!entry.record) {
            for (const row of entry.targets) rows.add(row)
            continue
        }
        if (entry.record.kind === "replace" && entry.record.field === "text") continue
        const key = entryCallKey(entry)
        if (key) hold(key, writtenFields(entry.record))
    }
    return { calls, rows, pinned }
}
/** Whether another owner holds any field of a call's display (`displayFields`). */
export const isHeld = (holdings: Holdings, messageID: string, callID: string, display: ReadonlySet<AppliedField> = BOTH): boolean =>
    holdings.rows.has(messageID) || overlaps(holdings.calls.get(callKey(messageID, callID)), display)
/** Whether an application's ordinary records (`ordinaryRecordCalls`) take a call's display over. */
export const takesOver = (calls: ReadonlyMap<CallKey, ReadonlySet<AppliedField>>, key: CallKey, display: ReadonlySet<AppliedField>): boolean =>
    overlaps(calls.get(key), display)

/** The plan fields `finalizeAppliedCallPlan` reads and rewrites (a structural `AppliedCallPlan`). */
export interface FinalizablePlan {
    readonly records: readonly CoreRecord[]
    readonly retire: readonly string[]
    readonly supersede: readonly { readonly by: string; readonly ids: readonly string[] }[]
    readonly deferred: readonly CoreRecord[]
    readonly deferredSupersede?: readonly { readonly by: string; readonly ids: readonly string[] }[]
    readonly waiting: number
}

/**
 * C5 rule 8, enforced at compile: an applied-call plan may not write a call that the same change's ordinary
 * records write, and every live applied-call record of such a call is retired in that commit (except one
 * another owner's record supersedes). Callers plan with `takenOver` so this is normally a no-op; it keeps a
 * Core commit valid (no `duplicate-sibling`) and no ordinary record dependent on an applied-call record.
 */
export function finalizeAppliedCallPlan<P extends FinalizablePlan>(
    plan: P,
    view: Pick<CoreView, "records">,
    calls: ReadonlyMap<CallKey, ReadonlySet<AppliedField>>,
): P {
    if (!calls.size) return plan
    // A call's display here: the fields its planned records and its live applied-call records occupy.
    const display = new Map<CallKey, Set<AppliedField>>()
    const note = (key: CallKey | undefined, field: AppliedField | undefined) => {
        if (!key || !field) return
        display.set(key, new Set([...(display.get(key) ?? []), field]))
    }
    for (const record of [...plan.records, ...plan.deferred]) note(recordCallKey(record), fieldOf(record))
    for (const entry of view.records) if (!entry.retired && isAppliedEntry(entry)) note(entryCallKey(entry), fieldOf(entry.record))
    const taken = new Set([...display].filter(([key, fields]) => takesOver(calls, key, displayFields(undefined, fields))).map(([key]) => key))
    if (!taken.size) return plan
    const mine = (record: CoreRecord) => taken.has(recordCallKey(record) ?? "")
    const records = plan.records.filter((record) => !mine(record)),
        deferred = plan.deferred.filter((record) => !mine(record))
    const kept = new Set([...records, ...deferred].map((record) => record.id))
    const { pinned } = heldCalls(view)
    const retire = new Set(plan.retire)
    for (const entry of view.records)
        if (!entry.retired && isAppliedEntry(entry) && !pinned.has(entry.id) && taken.has(entryCallKey(entry) ?? ""))
            retire.add(entry.id)
    return {
        ...plan,
        records,
        deferred,
        retire: [...retire],
        supersede: plan.supersede.filter((edge) => kept.has(edge.by)),
        ...(plan.deferredSupersede ? { deferredSupersede: plan.deferredSupersede.filter((edge) => kept.has(edge.by)) } : {}),
        waiting: Math.min(plan.waiting, deferred.length),
    }
}

/** C5 rule 8: the calls a set of compiled records writes other than through applied-call records, each with the
 * fields written (`dropItem` writes both). */
export function ordinaryRecordCalls(records: readonly CoreRecord[]): Map<CallKey, Set<AppliedField>> {
    const calls = new Map<CallKey, Set<AppliedField>>()
    for (const record of records) {
        if (isAppliedRecord(record) || (record.kind === "replace" && record.field === "text")) continue
        const key = recordCallKey(record)
        if (!key) continue
        calls.set(key, new Set([...(calls.get(key) ?? []), ...writtenFields(record)]))
    }
    return calls
}

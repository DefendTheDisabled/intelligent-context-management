import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import { stableCanonicalJson } from "../../state/fingerprints"
import type { PreRenderFacts } from "./owner-contract"
import type { CoreCommit, CoreRecord, CoreRecordView, CoreView, RecordCore } from "./records/types"
import { readHandoverBoundary, scopeToHandover } from "./handover"
import { IcmV2Superseded } from "./superseded"

/** CP-ctx-090: an applied-call record replaces a call's input or (a compress T pair) its result. */
type InputRecord = Extract<CoreRecord, { kind: "replace"; field: "tool.input" | "tool.output" }>
type AppliedField = InputRecord["field"]
const isAppliedReplace = (record: CoreRecord | undefined): record is InputRecord =>
    record?.kind === "replace" && (record.field === "tool.input" || record.field === "tool.output")
export interface AppliedCallRestoredInput {
    readonly messageID: SessionMessage.ID
    readonly seq: number
    readonly callID: string
    /** Absent on facts from before CP-ctx-090, which were inputs. */
    readonly field?: AppliedField
    readonly full: Readonly<Record<string, unknown>> | string
    readonly previous: Readonly<Record<string, unknown>> | string
}
/** A stored tool item's result as ICM reads it (`evidence.ts`): its text items joined. */
export function rawToolOutput(part: { readonly state: any }): string | undefined {
    if (part.state?.status !== "completed") return undefined
    return ((part.state.content ?? []) as { type: string; text?: string }[])
        .filter((item) => item.type === "text")
        .map((item) => item.text ?? "")
        .join("\n\n")
}
/** The stored value an applied-call record of `field` replaces, or undefined when it is unavailable. */
export function rawFieldValue(part: { readonly state: any }, field: AppliedField): unknown {
    if (field === "tool.output") return rawToolOutput(part)
    const input = part.state?.input
    return input && typeof input === "object" && !Array.isArray(input) ? input : undefined
}
export interface AppliedCallRestore {
    readonly revision: number
    readonly authorKind: CoreView["commits"][number]["authorKind"]
    readonly hasDelta: boolean
    readonly inputs: readonly AppliedCallRestoredInput[]
}
const applied = (entry: CoreRecordView) =>
    (entry.meta as { kind?: string })?.kind === "applied-call"
const same = (a: unknown, b: unknown): boolean =>
    a === b ||
    (a !== undefined && b !== undefined && stableCanonicalJson(a) === stableCanonicalJson(b))

/** Restoration detection, not a second qualification policy: did any replaced
 * value become its raw value again? A basis-only supersession is pricing-neutral. */
export function restoresInput(previous: unknown, next: unknown, full: unknown): boolean {
    if (same(previous, full)) return false
    if (same(next, full)) return true
    if (
        !previous ||
        !next ||
        !full ||
        typeof previous !== "object" ||
        typeof next !== "object" ||
        typeof full !== "object"
    )
        return false
    return Object.keys(full).some((key) =>
        restoresInput((previous as any)[key], (next as any)[key], (full as any)[key]),
    )
}

interface Transition {
    revision: number
    before: CoreRecordView
    after?: InputRecord
}
export interface AppliedCallRestoreTarget {
    readonly recordID: string
    readonly messageID: SessionMessage.ID
    readonly callID: string
}
type ObserveTarget = (target: AppliedCallRestoreTarget, required: boolean, upkeep?: string) => void
async function inputsFor(
    core: RecordCore,
    sessionID: Session.ID,
    view: CoreView,
    transitions: readonly Transition[],
    observe?: ObserveTarget,
) {
    // Identical presented values cannot restore anything, regardless of raw input.
    // Expose only a changed-metadata replacement as presentation-neutral upkeep.
    transitions = transitions.filter(({ before, after }) => {
        const record = before.record
        if (
            after &&
            isAppliedReplace(record) &&
            record.field === after.field &&
            record.target.messageID === after.target.messageID &&
            record.target.callID === after.target.callID &&
            same(record.value, after.value)
        ) {
            observe?.(
                { recordID: before.id, ...record.target },
                false,
                same(before.meta, after.meta) ? undefined : after.id,
            )
            return false
        }
        return true
    })
    const ids = [...new Set(transitions.flatMap(({ before }) => before.targets))]
    if (!ids.length) return []
    const rows = await core.bodies(sessionID, ids, { presented: false })
    const byID = new Map(rows.map((row) => [row.id, row]))
    const seqs = new Map(view.rows.map((row) => [row.id, row.seq]))
    return transitions.flatMap(({ revision, before, after }) => {
        const record = before.record
        if (!isAppliedReplace(record))
            throw new Error(`ICM restoration input record unavailable: ${before.id}`)
        const target = { recordID: before.id, ...record.target }
        const row = byID.get(record.target.messageID)
        // A removed row/call has no input in the request to charge.
        const part =
            row?.type === "assistant"
                ? row.content.find(
                      (item) => item.type === "tool" && item.id === record.target.callID,
                  )
                : undefined
        if (part?.type !== "tool") {
            // Missing raw storage is uncertainty, not proof that a known row vanished.
            if (row || !seqs.has(record.target.messageID)) observe?.(target, false)
            return []
        }
        const full = rawFieldValue(part, record.field) as AppliedCallRestoredInput["full"] | undefined
        if (full === undefined)
            throw new Error(`ICM restoration raw input malformed: ${before.id}`)
        const restoring = restoresInput(record.value, after?.value ?? full, full)
        observe?.(target, restoring)
        if (after && !restoring) return []
        const seq = seqs.get(record.target.messageID)
        if (seq === undefined) throw new Error(`ICM restoration row seq unavailable: ${before.id}`)
        return [
            {
                revision,
                input: {
                    messageID: record.target.messageID,
                    seq,
                    callID: record.target.callID,
                    ...(record.field === "tool.output" ? { field: record.field } : {}),
                    full: structuredClone(full),
                    previous: structuredClone(record.value),
                } satisfies AppliedCallRestoredInput,
            },
        ]
    })
}

/** Prepare facts from the SAME before-view as a CAS-bound write. Nothing is
 * emitted until Core accepts; all four writers use this one detector. */
export async function prepareAppliedCallRestore(
    core: RecordCore,
    sessionID: Session.ID,
    view: CoreView,
    batch: Pick<CoreCommit, "records" | "retire" | "supersede">,
    observe?: ObserveTarget,
): Promise<readonly AppliedCallRestoredInput[]> {
    view = scopeToHandover(view, await readHandoverBoundary(core, sessionID, view))
    const retire = new Set(batch.retire),
        replacements = new Map(batch.records.map((record) => [record.id, record]))
    const edges = new Map(
        (batch.supersede ?? []).flatMap((edge) => edge.ids.map((id) => [id, edge.by] as const)),
    )
    const candidates = view.records.filter(
        (entry) =>
            applied(entry) &&
            !entry.retired &&
            !entry.masked &&
            (retire.has(entry.id) || edges.has(entry.id)),
    )
    if (!candidates.length) return []
    // A metadata-only view is sufficient until an actual restoration/supersession needs its old value.
    const raw = candidates.every((entry) => entry.record)
        ? view
        : await core.view(sessionID, { presented: false, bodies: true })
    const full = scopeToHandover(raw, await readHandoverBoundary(core, sessionID, raw))
    const byID = new Map(full.records.map((entry) => [entry.id, entry]))
    const transitions = candidates.map((candidate): Transition => {
        const before = byID.get(candidate.id)
        if (!before) throw new Error(`ICM restoration predecessor unavailable: ${candidate.id}`)
        const next = replacements.get(edges.get(candidate.id) ?? "")
        return {
            revision: 0,
            before,
            ...(!retire.has(candidate.id) && isAppliedReplace(next) && isAppliedReplace(before.record) &&
                next.field === before.record.field
                ? { after: next }
                : {}),
        }
    })
    // A retirement's actual row/call is available after record expansion, before
    // the indispensable raw-input await. Supersessions require the full comparison.
    for (const { before, after } of transitions) {
        const record = before.record
        if (
            !after &&
            isAppliedReplace(record) &&
            full.rows.some((row) => row.id === record.target.messageID)
        )
            observe?.({ recordID: before.id, ...record.target }, true)
    }
    return (await inputsFor(core, sessionID, full, transitions, observe)).map((item) => item.input)
}

export function acceptedAppliedCallRestore(
    revision: number,
    inputs: readonly AppliedCallRestoredInput[],
    batch: Pick<CoreCommit, "author" | "delta">,
): AppliedCallRestore | undefined {
    return inputs.length
        ? { revision, authorKind: batch.author.kind, hasDelta: batch.delta !== undefined, inputs }
        : undefined
}

export interface AppliedCallHead {
    readonly recordID: string
    readonly createdRevision: number
    /** An input head's object, or (CP-ctx-090) a result head's text. */
    readonly value: Readonly<Record<string, unknown>> | string
}
export interface AppliedCallHeadTransition {
    readonly revision: number
    /** null is raw input. The predecessor's creation revision is carried by before. */
    readonly before: AppliedCallHead | null
    readonly after: AppliedCallHead | null
    /** null identifies a native retirement, not an invented owner commit. */
    readonly authorKind: CoreView["commits"][number]["authorKind"] | null
    readonly hasDelta: boolean
    readonly deltaStale: boolean
    /** CP-ctx-090 (code review R3-M2): what the field presents with no applied-call head just before and at this
     * revision: the ordinary record effective then, or the raw value. Absent means the call's `full`. */
    readonly beforeBare?: Readonly<Record<string, unknown>> | string
    readonly afterBare?: Readonly<Record<string, unknown>> | string
}
export interface AppliedCallAccountingView {
    readonly revision: number
    readonly afterRevision: number
    readonly calls: readonly {
        readonly messageID: SessionMessage.ID
        readonly seq: number
        readonly callID: string
        /** CP-ctx-090: the field this timeline replaces; absent means the input. Each field has its own item. */
        readonly field?: AppliedField
        /** The field's value with no applied-call head now: the effective ordinary record, else raw. */
        readonly full: Readonly<Record<string, unknown>> | string
        /** The same at the reading cut (`afterRevision`); absent means `full`. */
        readonly readingBare?: Readonly<Record<string, unknown>> | string
        readonly atReading: AppliedCallHead | null
        readonly current: AppliedCallHead | null
        readonly transitions: readonly AppliedCallHeadTransition[]
    }[]
}

/** M2a's authoritative, fresh C0 pull. Push restoration facts are notifications,
 * NOT a charge ledger. Includes births (including a re-hide without supersede),
 * supersessions and retirements; vanished commits/rows disappear with Core undo.
 * M2a owns population filtering, the reading and delta-priced assumed presentation,
 * positive current-minus-assumed growth, and v1's conservative whole-row overlap.
 * No pricing, durable duplicate, request cache or raw-history load lives here. */
export async function readAppliedCallAccounting(
    core: RecordCore,
    facts: Pick<PreRenderFacts, "sessionID" | "revision">,
    options: { readonly afterRevision?: number; readonly view?: CoreView } = {},
): Promise<AppliedCallAccountingView> {
    let view = options.view ?? (await core.view(facts.sessionID, { presented: false }))
    if (view.revision !== facts.revision)
        throw new IcmV2Superseded("ICM applied-call view revision differs from the request")
    view = scopeToHandover(view, await readHandoverBoundary(core, facts.sessionID, view))
    const afterRevision = options.afterRevision ?? 0
    if (!Number.isSafeInteger(afterRevision) || afterRevision < 0 || afterRevision > view.revision)
        throw new Error("ICM applied-call reading revision is outside the current view")
    // Ordinary requests only scan the metadata the view already returns. Unchanged
    // calls need no raw input or record bodies. A changed row can hold several calls;
    // their individual transitions are filtered below after the by-ID read.
    const changedRows = new Set(
        view.records
            .filter(
                (entry) =>
                    applied(entry) &&
                    ((entry.createdSeq > afterRevision && entry.createdSeq <= facts.revision) ||
                        (entry.retired &&
                            entry.retired.rev > afterRevision &&
                            entry.retired.rev <= facts.revision)),
            )
            .flatMap((entry) => entry.targets),
    )
    if (!changedRows.size) return { revision: view.revision, afterRevision, calls: [] }
    // CP-ctx-090 (code review M04, R3-M2): an ordinary replacement of the same call and field is what that field
    // presents while no applied-call head is live. Which one depends on the revision, so every such record is read
    // (retired and superseded ones too) and the field's no-head value is resolved at each cut below.
    const ordinary = (entry: CoreRecordView) => !applied(entry) && entry.kind === "replace" &&
        entry.targets.some((id) => changedRows.has(id))
    if (view.records.some((entry) => (applied(entry) || ordinary(entry)) && !entry.record)) {
        view = await core.view(facts.sessionID, { presented: false, bodies: true })
        view = scopeToHandover(view, await readHandoverBoundary(core, facts.sessionID, view))
    }
    if (view.revision !== facts.revision)
        throw new IcmV2Superseded("ICM applied-call view revision moved while reading bodies")
    const groups = new Map<string, CoreRecordView[]>()
    for (const entry of view.records.filter(applied)) {
        if (!entry.targets.some((id) => changedRows.has(id))) continue
        const record = entry.record
        if (!isAppliedReplace(record))
            throw new Error(`ICM accounting input record unavailable: ${entry.id}`)
        const key = `${record.target.messageID}\0${record.target.callID}\0${record.field}`
        const group = groups.get(key) ?? []
        group.push(entry)
        groups.set(key, group)
    }
    const ids = [...new Set([...groups.values()].flatMap((entries) => entries[0].targets))]
    const rows = ids.length ? await core.bodies(facts.sessionID, ids, { presented: false }) : []
    const byID = new Map(rows.map((row) => [row.id, row])),
        seqs = new Map(view.rows.map((row) => [row.id, row.seq]))
    const commits = new Map(view.commits.map((commit) => [commit.revision, commit]))
    const successors = new Map<string, CoreRecordView[]>()
    for (const entry of view.records)
        if (ordinary(entry) && isAppliedReplace(entry.record)) {
            const key = `${entry.record.target.messageID}\0${entry.record.target.callID}\0${entry.record.field}`
            successors.set(key, [...(successors.get(key) ?? []), entry])
        }
    const head = (entries: readonly CoreRecordView[], at: number): AppliedCallHead | null => {
        const live = entries.filter(
            (entry) => entry.createdSeq <= at && (!entry.retired || entry.retired.rev > at),
        )
        const masked = new Set(live.flatMap((entry) => entry.supersedes))
        const heads = live.filter((entry) => !masked.has(entry.id))
        if (heads.length > 1) throw new Error("ICM accounting found competing input heads")
        const entry = heads[0],
            record = entry?.record as InputRecord | undefined
        return entry
            ? {
                  recordID: entry.id,
                  createdRevision: entry.createdSeq,
                  value: structuredClone(record!.value),
              }
            : null
    }
    const calls: AppliedCallAccountingView["calls"][number][] = []
    for (const entries of groups.values()) {
        const target = (entries[0].record as InputRecord).target,
            field = (entries[0].record as InputRecord).field,
            row = byID.get(target.messageID)
        const part =
            row?.type === "assistant"
                ? row.content.find((item) => item.type === "tool" && item.id === target.callID)
                : undefined
        if (part?.type !== "tool") continue // A removed call is not presented or charged.
        const raw = rawFieldValue(part, field) as Readonly<Record<string, unknown>> | string | undefined,
            seq = seqs.get(target.messageID)
        if (raw === undefined || seq === undefined)
            throw new Error("ICM accounting raw input or row sequence unavailable")
        const ordinaryEntries = successors.get(`${target.messageID}\0${target.callID}\0${field}`) ?? []
        /** The field with no applied-call head at revision `at`: the ordinary record effective then, else raw. Core can
         * hold overlapping ordinary siblings after a revert or fork and presents the later one (`present.ts`, records
         * applied in order), so this takes the last live, unsuperseded one rather than asserting there is one (R4-S1). */
        const bare = (at: number) => {
            const live = ordinaryEntries.filter((entry) => entry.createdSeq <= at && (!entry.retired || entry.retired.rev > at))
            const masked = new Set(live.flatMap((entry) => entry.supersedes))
            const effective = live.filter((entry) => !masked.has(entry.id)).at(-1)
            return structuredClone((effective?.record as InputRecord | undefined)?.value ?? raw) as Readonly<Record<string, unknown>> | string
        }
        const full = bare(view.revision)
        const revisions = [
            ...new Set(
                entries.flatMap((entry) => [
                    entry.createdSeq,
                    ...(entry.retired ? [entry.retired.rev] : []),
                ]),
            ),
        ]
            .filter((revision) => revision > afterRevision && revision <= view.revision)
            .sort((a, b) => a - b)
        const transitions = revisions.flatMap((revision): AppliedCallHeadTransition[] => {
            const before = head(entries, revision - 1),
                after = head(entries, revision)
            if (before?.recordID === after?.recordID) return []
            const commit = commits.get(revision)
            return [
                {
                    revision,
                    before,
                    after,
                    authorKind: commit?.authorKind ?? null,
                    hasDelta: commit?.delta !== undefined,
                    deltaStale: commit?.deltaStale ?? false,
                    ...(ordinaryEntries.length ? { beforeBare: bare(revision - 1), afterBare: bare(revision) } : {}),
                },
            ]
        })
        if (!transitions.length) continue
        calls.push({
            ...target,
            seq,
            ...(field === "tool.output" ? { field } : {}),
            full,
            ...(ordinaryEntries.length ? { readingBare: bare(afterRevision) } : {}),
            atReading: head(entries, afterRevision),
            current: head(entries, view.revision),
            transitions,
        })
    }
    return { revision: view.revision, afterRevision, calls }
}

import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import { stableCanonicalJson } from "../../state/fingerprints"
import type { PreRenderFacts } from "./owner-contract"
import type { CoreCommit, CoreRecord, CoreRecordView, CoreView, RecordCore } from "./records/types"

type InputRecord = Extract<CoreRecord, { field: "tool.input" }>
export interface AppliedCallRestoredInput {
    readonly messageID: SessionMessage.ID
    readonly seq: number
    readonly callID: string
    readonly full: Readonly<Record<string, unknown>>
    readonly previous: Readonly<Record<string, unknown>>
}
export interface AppliedCallRestore {
    readonly revision: number
    readonly inputs: readonly AppliedCallRestoredInput[]
}
const applied = (entry: CoreRecordView) => (entry.meta as { kind?: string })?.kind === "applied-call"
const same = (a: unknown, b: unknown): boolean => a === b ||
    (a !== undefined && b !== undefined && stableCanonicalJson(a) === stableCanonicalJson(b))

/** Restoration detection, not a second qualification policy: did any replaced
 * value become its raw value again? A basis-only supersession is pricing-neutral. */
export function restoresInput(previous: unknown, next: unknown, full: unknown): boolean {
    if (same(previous, full)) return false
    if (same(next, full)) return true
    if (!previous || !next || !full || typeof previous !== "object" ||
        typeof next !== "object" || typeof full !== "object") return false
    return Object.keys(full).some((key) => restoresInput(
        (previous as any)[key], (next as any)[key], (full as any)[key]))
}

interface Transition { revision: number; before: CoreRecordView; after?: InputRecord }
async function inputsFor(core: RecordCore, sessionID: Session.ID, view: CoreView,
    transitions: readonly Transition[]) {
    const ids = [...new Set(transitions.flatMap(({ before }) => before.targets))]
    if (!ids.length) return []
    const rows = await core.bodies(sessionID, ids, { presented: false })
    const byID = new Map(rows.map((row) => [row.id, row]))
    const seqs = new Map(view.rows.map((row) => [row.id, row.seq]))
    return transitions.flatMap(({ revision, before, after }) => {
        const record = before.record
        if (record?.kind !== "replace" || record.field !== "tool.input")
            throw new Error(`ICM restoration input record unavailable: ${before.id}`)
        const row = byID.get(record.target.messageID)
        // A removed row/call has no input in the request to charge.
        const part = row?.type === "assistant"
            ? row.content.find((item) => item.type === "tool" && item.id === record.target.callID)
            : undefined
        if (part?.type !== "tool") return []
        const full = part.state.input
        if (!full || typeof full !== "object" || Array.isArray(full))
            throw new Error(`ICM restoration raw input malformed: ${before.id}`)
        if (after && !restoresInput(record.value, after.value, full)) return []
        const seq = seqs.get(record.target.messageID)
        if (seq === undefined) throw new Error(`ICM restoration row seq unavailable: ${before.id}`)
        return [{ revision, input: { messageID: record.target.messageID, seq,
            callID: record.target.callID, full: structuredClone(full),
            previous: structuredClone(record.value) } satisfies AppliedCallRestoredInput }]
    })
}

/** Prepare facts from the SAME before-view as a CAS-bound write. Nothing is
 * emitted until Core accepts; all four writers use this one detector. */
export async function prepareAppliedCallRestore(core: RecordCore, sessionID: Session.ID,
    view: CoreView, batch: Pick<CoreCommit, "records" | "retire" | "supersede">,
): Promise<readonly AppliedCallRestoredInput[]> {
    const retire = new Set(batch.retire), replacements = new Map(batch.records.map((record) => [record.id, record]))
    const edges = new Map((batch.supersede ?? []).flatMap((edge) => edge.ids.map((id) => [id, edge.by] as const)))
    const candidates = view.records.filter((entry) => applied(entry) && !entry.retired && !entry.masked &&
        (retire.has(entry.id) || edges.has(entry.id)))
    if (!candidates.length) return []
    // A metadata-only view is sufficient until an actual restoration/supersession needs its old value.
    const full = candidates.every((entry) => entry.record) ? view
        : await core.view(sessionID, { presented: false, bodies: true })
    const byID = new Map(full.records.map((entry) => [entry.id, entry]))
    const transitions = candidates.map((candidate): Transition => {
        const before = byID.get(candidate.id)
        if (!before) throw new Error(`ICM restoration predecessor unavailable: ${candidate.id}`)
        const next = replacements.get(edges.get(candidate.id) ?? "")
        return { revision: 0, before, ...(!retire.has(candidate.id) && next?.kind === "replace" &&
            next.field === "tool.input" ? { after: next } : {}) }
    })
    return (await inputsFor(core, sessionID, full, transitions)).map((item) => item.input)
}

export function acceptedAppliedCallRestore(revision: number,
    inputs: readonly AppliedCallRestoredInput[]): AppliedCallRestore | undefined {
    return inputs.length ? { revision, inputs } : undefined
}

/** M2a's C0-typed accessor. Reconstruct accepted facts from Core's surviving
 * retirement/supersession history; no request cache, K-8 copy, or new journal.
 * M2a supplies its reading revision, and owns pricing/lifetime/whole-row overlap. */
export async function readAppliedCallRestorations(core: RecordCore,
    facts: Pick<PreRenderFacts, "sessionID">,
    options: { readonly afterRevision?: number; readonly view?: CoreView } = {},
): Promise<readonly AppliedCallRestore[]> {
    let view = options.view ?? await core.view(facts.sessionID, { presented: false })
    const relevant = view.records.filter(applied)
    const after = options.afterRevision ?? -1
    if (!relevant.some((entry) => (entry.retired?.reason === "owner" && entry.retired.rev > after) ||
        (entry.createdSeq > after && entry.supersedes.length))) return []
    if (relevant.some((entry) => !entry.record))
        view = await core.view(facts.sessionID, { presented: false, bodies: true })
    const entries = view.records.filter(applied), byID = new Map(entries.map((entry) => [entry.id, entry]))
    const commits = new Set(view.commits.map((commit) => commit.revision))
    const changes = new Map<number, Transition[]>()
    const add = (revision: number, before: CoreRecordView, after?: InputRecord) => {
        if (revision <= (options.afterRevision ?? -1) || !commits.has(revision)) return
        // Recover the head immediately before this mutation. Retiring masked
        // predecessors in the same batch must not charge them a second time.
        const masked = new Set(entries.filter((entry) => entry.createdSeq < revision &&
            (!entry.retired || entry.retired.rev >= revision)).flatMap((entry) => entry.supersedes))
        if (masked.has(before.id)) return
        const list = changes.get(revision) ?? []
        if (!list.some((item) => item.before.id === before.id)) list.push({ revision, before, after })
        changes.set(revision, list)
    }
    for (const entry of entries) {
        if (entry.retired?.reason === "owner") add(entry.retired.rev, entry)
        if (entry.record?.kind === "replace" && entry.record.field === "tool.input")
            for (const id of entry.supersedes) {
                const previous = byID.get(id)
                if (previous) add(entry.createdSeq, previous, entry.record)
            }
    }
    const inputs = await inputsFor(core, facts.sessionID, view, [...changes.values()].flat())
    return [...changes.keys()].sort((a, b) => a - b).flatMap((revision) => {
        const fact = acceptedAppliedCallRestore(revision, inputs.filter((item) => item.revision === revision).map((item) => item.input))
        return fact ? [fact] : []
    })
}

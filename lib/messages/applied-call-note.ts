import { formatBlockRef, parseBoundaryId } from "../boundary-refs"
import { parseBlockRef } from "../ref-grammar"

/**
 * CP-ctx-090 C2 — the note ICM 3.x shows as the result of a deliberately applied `compress` call,
 * whose displayed arguments become `{}`.
 *
 * The note is historical attribution: it names the block the call's summary became and restates the
 * call's own arguments, so a later carry, replacement or prune of that block leaves it true. Its
 * variable parts are encoded so they stay inert data: the topic is cut, JSON-quoted and has `<`/`>`
 * escaped; endpoints and refs must be canonical, or there is no note and the call keeps its display.
 *
 * Variant `"label"` is production. Variant `"system-reminder"` exists for the replay pilot to compare a
 * harness tag with ICM's label (CP-ctx-090 D2); nothing in production selects it.
 */
export type AppliedNoteVariant = "label" | "system-reminder"

export const APPLIED_NOTE_LABEL = "ICM · "
const TOPIC_LIMIT = 100
const COMPOUND_REF = /^msg\d+(?:-[A-Za-z0-9_]+)?$/

/** The topic as inert quoted data, or undefined when there is none to quote. */
export function encodeNoteTopic(topic: unknown): string | undefined {
    if (typeof topic !== "string") return undefined
    let text = topic.trim()
    if (!text) return undefined
    if ([...text].length > TOPIC_LIMIT) text = [...text].slice(0, TOPIC_LIMIT).join("") + "…"
    return JSON.stringify(text).replace(/</g, "\\u003c").replace(/>/g, "\\u003e")
}

const canonicalEndpoint = (value: unknown) =>
    typeof value === "string" ? parseBoundaryId(value)?.ref : undefined
const canonicalPreserve = (value: unknown) => {
    if (typeof value !== "string") return undefined
    const text = value.trim()
    return COMPOUND_REF.test(text) ? text : undefined
}
const canonicalReplace = (value: unknown) => {
    if (typeof value !== "string") return undefined
    // This describes a historical call, not a new replace argument. Keep CP-ctx-090's
    // existing case/whitespace normalization; the shared parser still rejects unsafe IDs.
    const id = parseBlockRef(value.trim().toLowerCase())
    return id === null ? undefined : formatBlockRef(id)
}
const list = (values: unknown, canonical: (value: unknown) => string | undefined): string[] | undefined => {
    if (values === undefined) return []
    if (!Array.isArray(values)) return undefined
    const out: string[] = []
    for (const value of values) {
        const ref = canonical(value)
        if (!ref) return undefined
        out.push(ref)
    }
    return out
}

/** The note for a compress call's stored input whose summary became block `blockId`; undefined when any part cannot be
 * encoded. CP-ctx-090 Revision 8 (Sean's wording review): it leads with what became of the summary, then says ICM pruned
 * the call's arguments, so the `{}` above it is not read as the call that was applied. */
export function appliedCompressNote(
    input: unknown,
    blockId: number,
    variant: AppliedNoteVariant = "label",
): string | undefined {
    if (!Number.isSafeInteger(blockId) || blockId < 1 || input === null || typeof input !== "object" || Array.isArray(input))
        return undefined
    const args = input as Record<string, any>
    const topic = encodeNoteTopic(args.topic)
    const content = args.content
    if (!topic || content === null || typeof content !== "object" || Array.isArray(content)) return undefined
    const start = canonicalEndpoint(content.startId), end = canonicalEndpoint(content.endId)
    const preserve = list(args.preserve, canonicalPreserve), replace = list(args.replace, canonicalReplace)
    if (!start || !end || !preserve || !replace) return undefined
    const range = start === end ? start : `${start} to ${end}`
    const refs = (preserve.length ? `, preserve ${preserve.join(", ")}` : "") +
        (replace.length ? `, replace ${replace.join(", ")}` : "")
    const body = `This call's summary became block b${blockId}, after which ICM pruned this call's arguments (topic ${topic}, range ${range}${refs}).`
    const note = variant === "label" ? APPLIED_NOTE_LABEL + body : `<system-reminder>${body}</system-reminder>`
    // One contract with the copy guard (code review M07): ICM shows only a note the guard refuses as a summary, so a
    // call whose note would exceed the recognizer's bounds (more than 64 refs in a list, or 6,000 characters) keeps
    // its display instead.
    return isAppliedCompressNote(note) ? note : undefined
}

// The recognizer accepts exactly what the encoder writes, in either variant, with any block and
// canonical refs, and with a trailing Core message label (`<icm-id>…</icm-id>`) that Core can append
// to a call's last text item. Each slot is bounded, so it cannot consume real prose around a note.
const NOTE_TOPIC = String.raw`"(?:[^"\\\n]|\\.){1,700}"`
const NOTE_REF = String.raw`(?:msg\d+(?:-[a-z0-9_]+)?|b\d+)`
const NOTE_BODY = String.raw`this call's summary became block b\d+, after which icm pruned this call's arguments \(topic ${NOTE_TOPIC}, range ${NOTE_REF}(?: to ${NOTE_REF})?(?:, preserve ${NOTE_REF}(?:, ${NOTE_REF}){0,63})?(?:, replace ${NOTE_REF}(?:, ${NOTE_REF}){0,63})?\)\.`
const NOTE_FORMS = new RegExp(
    String.raw`^(?:(?:icm · )?${NOTE_BODY}|<system-reminder> ?${NOTE_BODY} ?</system-reminder>)$`,
    "i",
)
/** At most one trailing Core message label, in its closed form (code review R3-M3: the bound is the note's). */
const CORE_LABEL = /(?: ?<icm-id>[a-z0-9]{1,32}<\/icm-id>)$/i
const NOTE_LIMIT = 6000

/** Whole value only: a note quoted inside substantive text is legitimate. The length bound applies to the
 * note itself, after removing one exact terminal Core label, so a labelled copy of any note ICM shows is refused. */
export function isAppliedCompressNote(text: string): boolean {
    const value = text.trim().replace(/\s+/g, " ").replace(CORE_LABEL, "")
    return value.length <= NOTE_LIMIT && NOTE_FORMS.test(value)
}

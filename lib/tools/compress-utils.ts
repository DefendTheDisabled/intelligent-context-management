import type { SessionState, WithParts, CompressSummary } from "../state"
import { formatBlockRef, formatBlockIdTag, parseBoundaryId } from "../boundary-refs"
import { parseBlockRef } from "../ref-grammar"
import { isStoredOnlyUserRow, isVisibleHostUserMessage } from "../messages/utils"
import { isReplayExcluded } from "../shared-utils"
import { isAppliedCompressNote } from "../messages/applied-call-note"
import { deriveCurrentCompressionSnapshot } from "../state/current-compression"
import type { CompressionSnapshot } from "../state/compress-journal"

/**
 * The block-carry grammar — LINE-ANCHORED and CASE-SENSITIVE, both deliberately.
 *
 * THE `i` FLAG MADE UPPERCASE PROSE PARSE AS A DIRECTIVE. An agent summarizing a document whose
 * items are labelled `B1`/`B2` writes `(B1)` as an ordinary citation, and this captured it as a
 * carry of block 1. Field incident (a compress call over range msg0193→msg0217): the summary
 * contained fifteen capital-B citations - "3 usage constants (B1)", "16 `tui.tsx` (B2)" - and
 * ZERO lowercase
 * `(b\d+)`. The call failed with `Invalid block placeholders for selected range: (b1), (b2)` and
 * `Duplicate block placeholders are not allowed: (b1), (b2)`, naming blocks that exist in the
 * session but were outside the selected range.
 *
 * THAT WAS HALF THE CLASS — CP-ctx-063 corrects the heading's causal framing. Case-sensitivity
 * closed the UPPERCASE half. Lowercase prose parsed as a directive before the `i` flag ever
 * existed and kept doing so after it was removed, and since `bN` is ICM's own documented
 * spelling, that was the LARGER half. It fired again three days after the case fix landed:
 * a field session, 2026-09-19, whose summary read ``carried `(b34)`/
 * `(b35)` placeholders`` — lowercase, in code spans, both blocks out of range. The
 * line-anchoring rule below is what closes that half.
 *
 * THE FAILURE WAS ALSO UNDIAGNOSABLE, which is why the incident cost so much. Those messages
 * re-render from the parsed integer through `formatBlockPlaceholder`, so they displayed `(b1)` —
 * a string appearing NOWHERE in the agent's input. The agent could not find its own text and went
 * looking for a range problem instead. Case-sensitivity removes that class at the source rather
 * than explaining it downstream: `(B1)` is now simply prose, and never a placeholder.
 *
 * ICM'S DOCUMENTED GRAMMAR IS LOWERCASE EVERYWHERE — `system.md`'s "A compressed block is its
 * `bN`", `icm-cmd promote b3`, and `formatBlockPlaceholder`'s own `(b${id})` output. Case
 * insensitivity was over-permissive and never specified.
 *
 * `{block_N}` IS RETIRED (CP-ctx-063 C2). It was a capture path NO agent-facing surface stated —
 * not the prompt, not the schema description, not the README, and `formatBlockPlaceholder` never
 * emitted it — so an agent that wrote it (quoting a template, pasting a fixture) would have been
 * captured by a grammar it was never told exists. That is this file's own thesis applied to the
 * alternative itself. It was provably unused: zero occurrences inside the summaries of all 656
 * compress calls in the plain snapshot corpus, on a summary-scoped instrument independent of the
 * snapshot-wide 79,482-snapshot scan that also found none.
 *
 * With ONE surface form per block ID remaining, `formatBlockPlaceholder`'s re-render from the
 * parsed integer is faithful by construction — the string ICM echoes is the string the agent
 * wrote. That retires the undiagnosability defect above WITHOUT adding lexeme-quoting machinery;
 * the need dissolves rather than being met. CP-ctx-095 also refuses line-final numeric markers
 * that are not canonical block refs, including the old leading-zero alias `(b07)`.
 *
 * A CARRY INSTRUCTION MUST END ITS LINE (CP-ctx-063 C1). `parseBlockPlaceholders` admits a match
 * only when nothing but whitespace follows it on that line; anywhere else the same characters are
 * prose ABOUT a block, which compress summaries — agents writing about their own management
 * history — produce constantly. The marker is two things at once, a disposition ("carry it") and
 * a position ("put it here"), and nothing else in ICM's agent-facing vocabulary is embedded in
 * free prose this way. That is the root of the class.
 *
 * MEASURED, NOT GUESSED. Across the whole plain snapshot corpus — 58,379 snapshots, 32.09 GiB,
 * 656 distinct compress calls — 92 `(bN)` occurrences appear in 50 calls. Of the 49 in ACCEPTED
 * calls, 48 end their line and NONE sits in a code span; of the 37 in calls rejected on a
 * placeholder arm, 30 sit in running prose. 25 of 656 calls (3.8%) — exactly half of those
 * writing a marker at all — were rejected by this grammar. The rule promotes what agents already
 * do into what ICM actually checks.
 *
 * LINE-FINAL, NOT "ALONE ON ITS LINE". Both rescue the same 21 of those 25, but the stricter rule
 * breaks a genuine carry form agents use (`carried forward: (b4)` followed by a newline) while
 * line-final breaks 0 of the 20 completed calls. The mechanism justifies it independently of
 * frequency: the splice inserts a whole multi-paragraph stored summary, which is coherent at the
 * end of a line and never coherent inside a sentence.
 *
 * THE PREDICATE IS POSITIONAL, NOT SEMANTIC — and the boundary is narrower than it looks. No
 * Markdown, quotation or fence analysis happens here. An inline code span is handled
 * INCIDENTALLY: `` `(b34)` `` is ignored because the closing backtick is non-whitespace, not
 * because ICM recognises code. A bare marker ending its line inside a FENCE or a BLOCK QUOTE is
 * still admitted — the residual, stated precisely: a line-final `(bN)` naming an in-range block
 * is read as a carry regardless of what surrounds it. Zero occurrences in the 92 observed; it
 * fails loudly whenever the named block is out of range, which is the common case. The bound is
 * CORPUS-CONDITIONAL — measured on management summaries, which rarely quote outside material at
 * length — so read it as "not observed here", not "rare in general". Detecting it would mean
 * adding the Markdown parser this design declines; the cheapest revision if a field instance
 * appears is narrowing to markers ALONE on their line, not a parser.
 *
 * Introduced with the `i` flag at `c8697da` (2026-02-25). **Pre-existing, and present verbatim in
 * canonical `54a33bc`** — so this is not a field-build regression, and canonical needs the same
 * fix wherever it is served.
 */
// Recognize numeric-looking candidates so a malformed line-final marker fails rather than
// silently becoming prose. The shared block parser, not this scanner, decides validity.
const BLOCK_PLACEHOLDER_REGEX = /\((b\d+)\)/g

export interface CompressToolArgs {
    topic: string
    content: {
        startId: string
        endId: string
        summary: string
    }
    /** Refs retained beside the summary against this compress. */
    preserve?: string[]
    /** Canonical `bN` refs whose stored text is not carried into the summary. */
    replace?: string[]
}

export interface BoundaryReference {
    kind: "message" | "compressed-block"
    rawIndex: number
    messageId?: string
    blockId?: number
    anchorMessageId?: string
}

export interface SearchContext {
    rawMessages: WithParts[]
    rawMessagesById: Map<string, WithParts>
    rawIndexById: ReadonlyMap<string, number>
    summaryByBlockId: ReadonlyMap<number, CompressSummary>
}

export interface RangeResolution {
    startReference: BoundaryReference
    endReference: BoundaryReference
    messageIds: string[]
    toolIds: string[]
    requiredBlockIds: number[]
}

export interface ParsedBlockPlaceholder {
    raw: string
    blockId: number
    startIndex: number
    endIndex: number
}

export interface InjectedSummaryResult {
    expandedSummary: string
    consumedBlockIds: number[]
}

export function formatCompressedBlockHeader(_blockId: number): string {
    return "[Compressed conversation section]"
}

export function formatCompressedBlockFooter(blockId: number): string {
    return formatBlockIdTag(blockId)
}

export function formatBlockPlaceholder(blockId: number): string {
    return `(b${blockId})`
}

export function validateCompressArgs(args: CompressToolArgs): void {
    // OpenCode validates a stripped parse but executes the original object; reject known nested keys.
    const content: unknown = args.content
    if (typeof content === "object" && content !== null) {
        const misplaced = ["replace", "preserve"].filter((field) =>
            Object.prototype.hasOwnProperty.call(content, field),
        )

        if (misplaced.length === 2) {
            throw new Error(
                "Compress failed: `content.replace` and `content.preserve` are misplaced; both are top-level arguments. Move them outside `content` and retry. This call staged nothing and did not change your queue.",
            )
        }
        if (misplaced[0] === "replace") {
            throw new Error(
                "Compress failed: `content.replace` is misplaced; `replace` is a top-level argument. Move it outside `content` and retry. This call staged nothing and did not change your queue.",
            )
        }
        if (misplaced[0] === "preserve") {
            throw new Error(
                "Compress failed: `content.preserve` is misplaced; `preserve` is a top-level argument. Move it outside `content` and retry. This call staged nothing and did not change your queue.",
            )
        }
    }

    if (typeof args.topic !== "string" || args.topic.trim().length === 0) {
        throw new Error("topic is required and must be a non-empty string")
    }

    if (typeof args.content?.startId !== "string" || args.content.startId.trim().length === 0) {
        throw new Error("content.startId is required and must be a non-empty string")
    }

    if (typeof args.content?.endId !== "string" || args.content.endId.trim().length === 0) {
        throw new Error("content.endId is required and must be a non-empty string")
    }

    if (typeof args.content?.summary !== "string" || args.content.summary.trim().length === 0) {
        throw new Error("content.summary is required and must be a non-empty string")
    }
    if (isAppliedCallPlaceholder(args.content.summary)) {
        throw new Error(COMPRESS_PLACEHOLDER_COPY_REFUSAL)
    }
}

/**
 * Compress's refusal for a summary that is wholly an applied-call placeholder (CP-ctx-082 C2;
 * text revised by CP-ctx-087 C12). The opening sentence is CP-ctx-082's, byte for byte: the
 * copy-mechanism collector classifies refusals by it. The rest describes the FIELD (it stages this
 * call's synthesis) and what a placeholder MARKS (an earlier call whose text was applied), never
 * how ICM displays applied calls, so it stays true whatever a later cut does to that display; it
 * is frozen across that cut's experiment. ICM assigns block IDs at application: copies mostly name
 * the next unallocated block. It quotes no placeholder, so it offers no copyable example. The
 * suffix is C12b's, shared by every compress refusal. Extract-distill's
 * `DISTILL_PLACEHOLDER_COPY_REFUSAL` carries the same facts.
 */
export const COMPRESS_PLACEHOLDER_COPY_REFUSAL =
    "Compress failed: `content.summary` holds an applied-call placeholder. A placeholder marks an earlier call whose text was applied; it is not a synthesis. `content.summary` stages this call's synthesis of the range, and ICM assigns block IDs when the queue is applied. Write that synthesis in full, including on retries. This call staged nothing and did not change your queue."

/**
 * Every applied-call stub ICM has shown, both kinds: CP-ctx-083's self-describing forms, which
 * `messages/active-representation.ts` now presents, and CP-ctx-077's earlier forms, which agents
 * can still hold in summaries or memory.
 */
const APPLIED_CALL_PLACEHOLDER_FORMS: readonly RegExp[] = [
    /^\[this text is a placeholder stub; this call's summary was applied as block b\d+\]$/,
    /^\[this text is a placeholder stub; the distillation was applied to this target\]$/,
    /^\[Applied as block b\d+; summary text omitted\]$/,
    /^\[Applied to this target; distillation text omitted\]$/,
]

/**
 * CP-ctx-087 C11 — an edited applied-call placeholder standing alone. Field calls submitted the
 * placeholder with small edits (another block number, "the summary", "to this range", a trailing
 * `(bN)`); the exact forms let them through and they were applied, so a real range became a
 * placeholder-like block. The clause after the preamble is closed to the phrasings ICM has
 * displayed (CP-ctx-083) and the edits observed; only `(bN)` tokens may follow the bracket. It is
 * tested on the value with whitespace runs collapsed, ignoring case. Quoting a placeholder inside a
 * synthesis, a bracket holding substantive text, and a summary of nothing but `(bN)` carries all
 * stay accepted (CP-ctx-077 T-18). Mechanical marker validation, not a judgment of substance.
 */
const APPLIED_CALL_MARKER_GRAMMAR =
    /^\[this text is a placeholder stub; (?:this call's|the) (?:summary|distillation) was applied(?: as block b\d+| to this (?:range|target))?\](?: \(b\d+\))*$/i

/** Whole-value only: quoting a placeholder inside substantive text is legitimate. CP-ctx-090 C7 adds
 * the note an applied compress call's result shows, in either variant and with a trailing Core label. */
export function isAppliedCallPlaceholder(text: string): boolean {
    const value = text.trim()
    if (APPLIED_CALL_PLACEHOLDER_FORMS.some((form) => form.test(value))) return true
    if (isAppliedCompressNote(value)) return true
    return APPLIED_CALL_MARKER_GRAMMAR.test(value.replace(/\s+/g, " "))
}

export function buildSearchContext(
    state: SessionState,
    rawMessages: WithParts[],
    snapshot: CompressionSnapshot = deriveCurrentCompressionSnapshot(state, rawMessages),
): SearchContext {
    const rawMessagesById = new Map<string, WithParts>()
    for (const msg of rawMessages) {
        rawMessagesById.set(msg.info.id, msg)
    }

    return {
        rawMessages,
        rawMessagesById,
        rawIndexById: snapshot.raw.messageIndexById,
        summaryByBlockId: snapshot.view.activeBlocks,
    }
}

/**
 * CP-ctx-082 C1 — one compress endpoint that named a stored-only row (such as an ICM receipt) and was
 * moved inward to the first boundary-admitted row of the named interval. `named` and `used` are
 * canonical refs; `skipped` counts the stored-only rows passed over, the named row included.
 */
export interface BoundaryNormalization {
    side: "start" | "end"
    named: string
    used: string
    skipped: number
}

export interface ResolvedBoundaries {
    startReference: BoundaryReference
    endReference: BoundaryReference
    /** Empty in the ordinary case, where both endpoints named admitted messages or blocks. */
    normalized: BoundaryNormalization[]
}

/**
 * CP-ctx-082 C1 — the refusal when every row from the start to the end is stored-only. It is true
 * in the one case that reaches it: both endpoints are stored-only, in order, with only stored-only
 * rows between them. `startRef` and `endRef` are the agent's refs.
 */
export const HIDDEN_ONLY_INTERVAL_REFUSAL = (startRef: string, endRef: string): string =>
    `Compress failed: none of the messages from ${startRef} to ${endRef} is shown to you (they are hidden records, such as ICM receipts), so the range holds nothing to compress. This call staged nothing and did not change your queue. Choose injected IDs visible in context.`

/**
 * Thrown with `HIDDEN_ONLY_INTERVAL_REFUSAL`'s text, so the compress tool can log the refusal. Its
 * `name` stays "Error", so however a host renders a tool error it reads as every other refusal.
 */
export class HiddenOnlyIntervalError extends Error {
    readonly startRef: string
    readonly endRef: string

    constructor(startRef: string, endRef: string) {
        super(HIDDEN_ONLY_INTERVAL_REFUSAL(startRef, endRef))
        this.startRef = startRef
        this.endRef = endRef
    }
}

/**
 * CP-ctx-092 C3 — the refusal for an inconsistency inside ICM while resolving a compress range: a
 * boundary the lookup resolved whose reference carries no message ID, or a resolved range holding no
 * message although its start resolved to one. No agent input reaches these sites:
 * `buildBoundaryReferenceLookup` admits exactly the rows `resolveRange` admits and always records the
 * IDs, over the one raw array `buildSearchContext` indexes. The text replaces DCP's boundary-mapping
 * message and the boundary-resolution guard's (CP-ctx-092 §2 quotes both), which named an internal
 * step and gave the agent nothing to act on (context-management:1989). Each call reads a
 * fresh policy view, so a retry is a real second attempt. `site` keeps the step for the operator log.
 */
export const RANGE_RESOLUTION_FAULT_REFUSAL =
    "Compress failed: an internal ICM error, not a problem with the IDs you gave. This call staged nothing and did not change your queue. Retry the call once; if it fails again, continue without this compress and mention the error in your response."

export type RangeResolutionFaultSite = "boundary-ids" | "range-messages" | "anchor-message-id" | "boundary-message-id"

/** Thrown with `RANGE_RESOLUTION_FAULT_REFUSAL`; its `name` stays "Error", as `HiddenOnlyIntervalError`'s does. */
export class RangeResolutionFaultError extends Error {
    readonly site: RangeResolutionFaultSite

    constructor(site: RangeResolutionFaultSite) {
        super(RANGE_RESOLUTION_FAULT_REFUSAL)
        this.site = site
    }
}

const unavailableBoundaryIssue = (side: "start" | "end", ref: string): string =>
    `${side}Id ${ref} is not available in the current conversation context. Choose an injected ID visible in context.`

/** A classified endpoint: a lookup hit, or a `msgNNNN` miss naming a stored-only row. */
type BoundaryEndpoint =
    | { kind: "hit"; reference: BoundaryReference }
    | { kind: "stored-only"; rawIndex: number }

/**
 * A stored row the host never sends: a stored-only user row (CP-ctx-082 C1) or, from CP-ctx-101 C1, a refused response
 * (`isReplayExcluded`). Neither is a compress boundary or range member: a boundary naming one moves inward, and an
 * interval holding only such rows is refused before the queue changes (CP-ctx-101 B1). The row keeps its number; a block
 * anchored on it stays reachable by its `bN`.
 */
const isUnsentRow = (row: WithParts): boolean => isStoredOnlyUserRow(row) || isReplayExcluded(row)

/**
 * CP-ctx-082 C1 — receipt-boundary normalization (CP §3 steps 1–7).
 *
 * ICM numbers every stored message and keeps the numbers stable, but
 * the host never sends a stored-only row (`isStoredOnlyUserRow`: a stored user message ICM did not
 * build with no part not marked `ignored`, such as an operator receipt) and ICM gives it no
 * `<icm-id>` tag. An agent that computes "the message after my last execute" from the gaps in its
 * own numbering therefore often names one, and the lookup refuses it. (That is the v1 line's
 * history. On this line a native v2 history holds no stored-only row — CP-ctx-082 §4.2, see
 * `isStoredOnlyUserRow` — so the walk never fires there; the resolver is carried so its logic stays
 * shared across lines, and it allocates nothing on the ordinary path, DD-5.) When a `msgNNNN` endpoint
 * misses the lookup and names such a row, the endpoint moves INWARD — a start toward later rows, an
 * end toward earlier ones — to the first row of the named interval that is not stored-only.
 *
 * ORDER. Parse; classify each endpoint; check ordering on the NAMED rows (a reversed range gets
 * today's ordering refusal even when a side is stored-only); walk only within the named interval.
 *
 * WHY THIS CANNOT CHANGE WHAT IS COMPRESSED (CP §4.1). `resolveRange` already skips every
 * stored-only row inside a range, and such a row holds no tool part in any shape the host produces.
 * A legacy-format block CAN be anchored at such a row and render visibly there
 * (`legacyRecordsFromV3`), so the walk refuses to pass any row that anchors an active block.
 *
 * WHAT IT DOES NOT DO. It never crosses a row that is not stored-only (general nearest-ID snapping
 * was rejected October 24: it can change what a summary stands for), never leaves the named
 * interval, never normalizes a `bN`, and never substitutes a stopping row the lookup does not admit
 * as a message. Each such case, and every unknown, malformed or row-less ID, keeps today's refusal,
 * byte-identical. Only an interval made wholly of stored-only rows gets the new refusal.
 *
 * COST. The ordinary path is today's: the lookup, nothing more. The walk, the active-anchor set and
 * the stopping row's ref (through `state.messageRefs.byRawId`) are computed only on a miss that
 * names a stored-only row.
 */
export function resolveBoundaryIds(
    context: SearchContext,
    state: SessionState,
    startId: string,
    endId: string,
): ResolvedBoundaries {
    const lookup = buildBoundaryReferenceLookup(context, state)
    const issues: string[] = []
    const parsedStartId = parseBoundaryId(startId)
    const parsedEndId = parseBoundaryId(endId)

    // 1. Parse.
    if (parsedStartId === null) {
        issues.push("startId is invalid. Use an injected message ID (msgNNNN) or block ID (bN).")
    }

    if (parsedEndId === null) {
        issues.push("endId is invalid. Use an injected message ID (msgNNNN) or block ID (bN).")
    }

    if (issues.length > 0) {
        throwCombinedIssues(issues)
    }

    const validStartId = parsedStartId as NonNullable<typeof parsedStartId>
    const validEndId = parsedEndId as NonNullable<typeof parsedEndId>

    // 2. Classify each endpoint.
    const classify = (parsed: typeof validStartId): BoundaryEndpoint | undefined => {
        const reference = lookup.get(parsed.ref)
        if (reference) return { kind: "hit", reference }
        if (parsed.kind !== "message") return undefined
        const rawId = state.messageRefs.byRef.get(parsed.ref)
        if (rawId === undefined) return undefined
        const rawIndex = context.rawIndexById.get(rawId)
        if (rawIndex === undefined) return undefined
        const row = context.rawMessages[rawIndex]
        if (!row || row.info.id !== rawId || !isUnsentRow(row)) return undefined
        return { kind: "stored-only", rawIndex }
    }

    const start = classify(validStartId)
    const end = classify(validEndId)

    if (!start) {
        issues.push(unavailableBoundaryIssue("start", validStartId.ref))
    }

    if (!end) {
        issues.push(unavailableBoundaryIssue("end", validEndId.ref))
    }

    if (issues.length > 0) {
        throwCombinedIssues(issues)
    }

    if (!start || !end) {
        throw new RangeResolutionFaultError("boundary-ids")
    }

    // 3. Order, on the named rows, before any walk.
    const namedStartIndex = start.kind === "hit" ? start.reference.rawIndex : start.rawIndex
    const namedEndIndex = end.kind === "hit" ? end.reference.rawIndex : end.rawIndex
    if (namedStartIndex > namedEndIndex) {
        throw new Error(
            `startId ${validStartId.ref} appears after endId ${validEndId.ref} in the conversation. Start must come before end.`,
        )
    }

    if (start.kind === "hit" && end.kind === "hit") {
        return { startReference: start.reference, endReference: end.reference, normalized: [] }
    }

    // 4. Walk, bounded by the named interval [namedStartIndex, namedEndIndex].
    const isStoredOnlyAt = (index: number): boolean => {
        const row = context.rawMessages[index]
        return row !== undefined && isUnsentRow(row)
    }
    const walk = (from: number, direction: 1 | -1): number | undefined => {
        for (
            let index = from;
            index >= namedStartIndex && index <= namedEndIndex;
            index += direction
        ) {
            if (!isStoredOnlyAt(index)) return index
        }
        return undefined
    }
    const startStop = start.kind === "stored-only" ? walk(start.rawIndex, 1) : undefined
    const endStop = end.kind === "stored-only" ? walk(end.rawIndex, -1) : undefined

    // 5a. Every row of the interval is stored-only: nothing to compress.
    if (
        (start.kind === "stored-only" && startStop === undefined) ||
        (end.kind === "stored-only" && endStop === undefined)
    ) {
        throw new HiddenOnlyIntervalError(validStartId.ref, validEndId.ref)
    }

    // 5b/5c, 6. Refuse a side whose walk would pass an active block's anchor or stop at a row the
    // lookup does not admit as a message; otherwise substitute the stopping row's ref.
    let activeAnchorIds: Set<string> | undefined
    const anchorsActiveBlock = (index: number): boolean => {
        activeAnchorIds ??= new Set(
            Array.from(context.summaryByBlockId.values(), (summary) => summary.anchorMessageId),
        )
        const row = context.rawMessages[index]
        return row !== undefined && activeAnchorIds.has(row.info.id)
    }
    const normalized: BoundaryNormalization[] = []
    const substitute = (
        side: "start" | "end",
        parsed: typeof validStartId,
        namedIndex: number,
        stopIndex: number,
    ): BoundaryReference | undefined => {
        const low = Math.min(namedIndex, stopIndex)
        const high = Math.max(namedIndex, stopIndex)
        for (let index = low; index <= high; index++) {
            if (index !== stopIndex && anchorsActiveBlock(index)) return undefined
        }
        const stopRow = context.rawMessages[stopIndex]
        const used = stopRow ? state.messageRefs.byRawId.get(stopRow.info.id) : undefined
        const reference = used === undefined ? undefined : lookup.get(used)
        if (
            used === undefined ||
            !reference ||
            reference.kind !== "message" ||
            reference.rawIndex !== stopIndex
        ) {
            return undefined
        }
        normalized.push({ side, named: parsed.ref, used, skipped: high - low })
        return reference
    }

    const startReference =
        start.kind === "hit"
            ? start.reference
            : substitute("start", validStartId, start.rawIndex, startStop as number)
    const endReference =
        end.kind === "hit"
            ? end.reference
            : substitute("end", validEndId, end.rawIndex, endStop as number)

    if (!startReference) {
        issues.push(unavailableBoundaryIssue("start", validStartId.ref))
    }

    if (!endReference) {
        issues.push(unavailableBoundaryIssue("end", validEndId.ref))
    }

    if (issues.length > 0) {
        throwCombinedIssues(issues)
    }

    if (!startReference || !endReference) {
        throw new RangeResolutionFaultError("boundary-ids")
    }

    // 7. Return.
    return { startReference, endReference, normalized }
}

function buildBoundaryReferenceLookup(
    context: SearchContext,
    state: SessionState,
): Map<string, BoundaryReference> {
    const lookup = new Map<string, BoundaryReference>()

    for (const [messageRef, messageId] of state.messageRefs.byRef) {
        const rawMessage = context.rawMessagesById.get(messageId)
        if (!rawMessage) {
            continue
        }
        // CP-040 §4.1 — admit VISIBLE HOST user messages as compress boundaries. The class
        // widens by exactly the all-synthetic host producers ICM previously mistook for its own
        // (§3.1); ICM-generated messages, empty messages and all-ignored messages stay excluded.
        if (rawMessage.info.role === "user" && !isVisibleHostUserMessage(rawMessage)) {
            continue
        }
        // CP-ctx-101 B1: a refused response is sent as nothing, so it is no message boundary (its block anchors stay).
        if (isReplayExcluded(rawMessage)) {
            continue
        }

        const rawIndex = context.rawIndexById.get(messageId)
        if (rawIndex === undefined) {
            continue
        }
        lookup.set(messageRef, {
            kind: "message",
            rawIndex,
            messageId,
        })
    }

    const summaries = Array.from(context.summaryByBlockId.values()).sort(
        (a, b) => a.blockId - b.blockId,
    )
    for (const summary of summaries) {
        const anchorMessage = context.rawMessagesById.get(summary.anchorMessageId)
        if (!anchorMessage) {
            continue
        }
        // CP-040 §4.1 — a visible host message may anchor a raw block, on the same widened class.
        if (anchorMessage.info.role === "user" && !isVisibleHostUserMessage(anchorMessage)) {
            continue
        }

        const rawIndex = context.rawIndexById.get(summary.anchorMessageId)
        if (rawIndex === undefined) {
            continue
        }
        const blockRef = formatBlockRef(summary.blockId)
        if (!lookup.has(blockRef)) {
            lookup.set(blockRef, {
                kind: "compressed-block",
                rawIndex,
                blockId: summary.blockId,
                anchorMessageId: summary.anchorMessageId,
            })
        }
    }

    return lookup
}

export function resolveRange(
    context: SearchContext,
    startReference: BoundaryReference,
    endReference: BoundaryReference,
): RangeResolution {
    const startRawIndex = startReference.rawIndex
    const endRawIndex = endReference.rawIndex
    const messageIds: string[] = []
    const messageSeen = new Set<string>()
    const toolIds: string[] = []
    const toolSeen = new Set<string>()
    const requiredBlockIds: number[] = []
    const requiredBlockSeen = new Set<number>()
    // CP-ctx-101 B1 / review R3-B1: a row Core sends nothing of is not selected, so a range never omits it afresh and
    // never takes its outputs. One exception keeps a visible block rewritable: a row that anchors an active block (an
    // older build could anchor one there) is already omitted under that block, so it joins the range as that block's
    // anchor, exactly as an ordinary anchor row does, and the range consumes the block. Its outputs are still not taken.
    let blockAnchorIds: Set<string> | undefined

    for (let index = startRawIndex; index <= endRawIndex; index++) {
        const rawMessage = context.rawMessages[index]
        if (!rawMessage) {
            continue
        }
        const unsent = isReplayExcluded(rawMessage)
        if (unsent) {
            blockAnchorIds ??= new Set(Array.from(context.summaryByBlockId.values(), (summary) => summary.anchorMessageId))
            if (!blockAnchorIds.has(rawMessage.info.id)) continue
        }
        // CP-040 §4.1 — admit visible host messages to the RANGE. This is the site whose prior
        // behavior `compress.ts`'s per-message veto comment relied on: it used to drop every
        // all-synthetic message here, which is why that comment could say async Task callbacks
        // "never reach this test at all". They do now, and that comment has been re-authored.
        if (rawMessage.info.role === "user" && !isVisibleHostUserMessage(rawMessage)) {
            continue
        }

        const messageId = rawMessage.info.id
        if (!messageSeen.has(messageId)) {
            messageSeen.add(messageId)
            messageIds.push(messageId)
        }
        if (unsent) continue

        const parts = Array.isArray(rawMessage.parts) ? rawMessage.parts : []
        for (const part of parts) {
            if (part.type !== "tool" || !part.callID) {
                continue
            }
            if (toolSeen.has(part.callID)) {
                continue
            }
            toolSeen.add(part.callID)
            toolIds.push(part.callID)
        }
    }

    const rangeMessageIdSet = new Set(messageIds)
    const summariesInRange: Array<{ blockId: number; rawIndex: number }> = []
    for (const summary of context.summaryByBlockId.values()) {
        if (!rangeMessageIdSet.has(summary.anchorMessageId)) {
            continue
        }

        const anchorIndex = context.rawIndexById.get(summary.anchorMessageId)
        if (anchorIndex === undefined) {
            continue
        }

        summariesInRange.push({
            blockId: summary.blockId,
            rawIndex: anchorIndex,
        })
    }

    summariesInRange.sort((a, b) => a.rawIndex - b.rawIndex || a.blockId - b.blockId)
    for (const summary of summariesInRange) {
        if (requiredBlockSeen.has(summary.blockId)) {
            continue
        }
        requiredBlockSeen.add(summary.blockId)
        requiredBlockIds.push(summary.blockId)
    }

    if (messageIds.length === 0) {
        throw new RangeResolutionFaultError("range-messages")
    }

    return {
        startReference,
        endReference,
        messageIds,
        toolIds,
        requiredBlockIds,
    }
}

export function resolveAnchorMessageId(startReference: BoundaryReference): string {
    if (startReference.kind === "compressed-block") {
        if (!startReference.anchorMessageId) {
            throw new RangeResolutionFaultError("anchor-message-id")
        }
        return startReference.anchorMessageId
    }

    if (!startReference.messageId) {
        throw new RangeResolutionFaultError("anchor-message-id")
    }
    return startReference.messageId
}

export function parseBlockPlaceholders(summary: string): ParsedBlockPlaceholder[] {
    const placeholders: ParsedBlockPlaceholder[] = []
    const regex = new RegExp(BLOCK_PLACEHOLDER_REGEX)

    let match: RegExpExecArray | null
    while ((match = regex.exec(summary)) !== null) {
        const full = match[0]
        // A carry marker is a block-level instruction: it splices a whole stored summary at
        // its position. It therefore counts only when it ends its line. Anywhere else the
        // same characters are prose about a block, which compress summaries write constantly.
        const lineEnd = summary.indexOf("\n", match.index + full.length)
        const rest = summary.slice(
            match.index + full.length,
            lineEnd === -1 ? summary.length : lineEnd,
        )
        if (rest.trim().length > 0) {
            continue
        }

        const parsed = parseBlockRef(match[1])
        if (parsed === null) {
            const marker = full.length <= 32 ? full : `${full.slice(0, 31)}…`
            throw new Error(
                `Compress failed: \`content.summary\` contains a malformed block carry marker: \`${marker}\`. To carry a block, use its exact ref in parentheses, for example \`(b3)\`. This call staged nothing and did not change your queue.`,
            )
        }
        placeholders.push({
            raw: full,
            blockId: parsed,
            startIndex: match.index,
            endIndex: match.index + full.length,
        })
    }

    return placeholders
}

/**
 * CP-033 §4.2/§4.4 — every in-range block gets an EXPLICIT disposition: carried as `(bN)`, or
 * named in `replace`. There is no third meaning and no positional exception.
 *
 * TWO DIFFERENT AXES, kept apart because they are easy to conflate. "No positional exception"
 * here is about position in the RANGE: no block is exempt from needing a disposition because of
 * where it sits (§4.4 removed the boundary exemption that once made `startId`/`endId` blocks
 * auto-carry). CP-ctx-063's anchoring rule is about position on a LINE: it decides which written
 * `(bN)` COUNTS as a carry at all, and it runs upstream in `parseBlockPlaceholders`. A marker
 * written mid-sentence never reaches this function as a placeholder, so the block it names
 * arrives here undisposed and is refused — which is the intended, legible outcome.
 *
 * §4.4 removed the boundary exemption that used to live here. A block supplied as an explicit
 * `bN` range boundary was exempt from the placeholder requirement and then silently
 * auto-carried, which consumed the block's identity on an act the agent never authored and
 * made ICM's own always-loaded prompt false. It also priced block-targeting unevenly: naming a
 * block as `startId`/`endId` cost no placeholder while naming the SAME block mid-range did — an
 * operational-friction asymmetry that rewarded boundary-targeting for reasons unrelated to
 * merit. Removing it makes a block cost the same wherever it sits in the range, so a `msgNNNN`
 * boundary and a `bN` boundary compete on merit alone.
 *
 * The two dispositions stay deliberately asymmetric in EFFORT, and that asymmetry is the
 * positive case of the same mechanism: `(bN)` costs nothing, while `replace` requires NAMING the
 * block — the destructive disposition is always an explicit act, never an omission. Whether a
 * prior `icm-cmd promote bN` is ALSO required is configuration since CP-ctx-067 Part A
 * (`protectedCompressedBlocks`, default off, decided by `compressedBlocksProtected`); the naming
 * requirement enforced here holds whatever that key says.
 *
 * Authority note: `replace` is an operation-local ACTION SELECTOR, parallel in kind to
 * `preserve`. It names what this operation does to a named object; it is not a source of
 * eligibility. Eligibility is checked by the caller against the one promotion grant.
 */
export function validateSummaryPlaceholders(
    placeholders: ParsedBlockPlaceholder[],
    requiredBlockIds: number[],
    summaryByBlockId: ReadonlyMap<number, CompressSummary>,
    replaceBlockIds: readonly number[] = [],
): void {
    const issues: string[] = []

    const requiredSet = new Set(requiredBlockIds)

    // `replace` is validated BEFORE the carried set. A duplicate or out-of-range entry there
    // would otherwise surface as a confusing "blocks in the range are neither carried nor
    // replaced" naming a block the author DID name — reporting the cause rather than its
    // downstream symptom. (String updated by CP-ctx-063 C3, which rewrote that arm.)
    const replaceSet = new Set<number>()
    const duplicateReplaceIds = new Set<number>()
    for (const id of replaceBlockIds) {
        if (replaceSet.has(id)) {
            duplicateReplaceIds.add(id)
            continue
        }
        replaceSet.add(id)
    }
    if (duplicateReplaceIds.size > 0) {
        issues.push(
            `replace names blocks more than once: ${[...duplicateReplaceIds].map(formatBlockRef).join(", ")}. Name each block once.`,
        )
    }

    const unknownReplace = [...replaceSet].filter((id) => !summaryByBlockId.has(id))
    if (unknownReplace.length > 0) {
        issues.push(
            `replace names blocks that do not exist in this conversation: ${unknownReplace.map(formatBlockRef).join(", ")}. Use block IDs visible in context.`,
        )
    }

    const outOfRangeReplace = [...replaceSet].filter(
        (id) => summaryByBlockId.has(id) && !requiredSet.has(id),
    )
    if (outOfRangeReplace.length > 0) {
        issues.push(
            `replace names blocks outside the selected range: ${outOfRangeReplace.map(formatBlockRef).join(", ")}. Replace only blocks the range contains, or widen the range to include them.`,
        )
    }

    const placeholderIds = placeholders.map((p) => p.blockId)
    const placeholderSet = new Set<number>()
    const duplicateIds = new Set<number>()

    for (const id of placeholderIds) {
        if (placeholderSet.has(id)) {
            duplicateIds.add(id)
            continue
        }
        placeholderSet.add(id)
    }

    // Both dispositions on one block is a contradiction, not a preference to resolve silently
    // in either direction.
    const bothWays = [...replaceSet].filter((id) => placeholderSet.has(id))
    if (bothWays.length > 0) {
        issues.push(
            `blocks are both carried and replaced: ${bothWays.map(formatBlockPlaceholder).join(", ")}. Choose one disposition for each.`,
        )
    }

    // §4.4: one rule, no positional exception. Every in-range block must be carried or
    // replaced. Fail-closed everywhere, where the boundary case used to fail open.
    const missing = requiredBlockIds.filter(
        (id) => !placeholderSet.has(id) && !replaceSet.has(id),
    )
    if (missing.length > 0) {
        issues.push(
            `blocks in the range are neither carried nor replaced: ${missing.map(formatBlockRef).join(", ")}. Carry each by ending a line with (bN) where its text belongs, or name it in replace.`,
        )
    }

    const unknown = placeholderIds.filter((id) => !summaryByBlockId.has(id))
    if (unknown.length > 0) {
        const uniqueUnknown = [...new Set(unknown)]
        issues.push(
            `your summary carries blocks that do not exist in this conversation: ${uniqueUnknown.map(formatBlockPlaceholder).join(", ")}. Use block IDs visible in context.`,
        )
    }

    const invalid = placeholderIds.filter((id) => !requiredSet.has(id))
    if (invalid.length > 0) {
        const uniqueInvalid = [...new Set(invalid)]
        issues.push(
            `your summary carries blocks outside the selected range: ${uniqueInvalid.map(formatBlockPlaceholder).join(", ")}. Carry only blocks the range contains, or widen the range to include them.`,
        )
    }

    if (duplicateIds.size > 0) {
        issues.push(
            `your summary carries blocks more than once: ${[...duplicateIds]
                .map(formatBlockPlaceholder)
                .join(", ")}. Carry each once, where its text belongs.`,
        )
    }

    if (issues.length > 0) {
        throwCombinedIssues(issues, { prefix: "Compress failed:", suffix: "This call staged nothing and did not change your queue." })
    }
}

/**
 * CP-033 §4.2 — expand carried blocks, and record replaced ones as consumed.
 *
 * WHICH matches count as carried is settled upstream, by CP-ctx-063's anchoring rule in
 * `parseBlockPlaceholders`: only a `(bN)` that ends its line arrives here. This function is
 * unchanged by that — it splices at `startIndex`/`endIndex`, whose semantics C1 deliberately
 * left alone, so the rule filters WHICH placeholders exist and never where their text lands.
 *
 * THE TWO DISPOSITIONS ARE IDENTICAL AT THE JOURNAL LEVEL, which is the finding that makes
 * replacement cheap: both `(bN)` and `replace` consume the block. The ONLY difference is
 * whether the predecessor's stored text is expanded into the successor's body. That is why
 * replacement needs no separate consumption path — `consumedBlockIds` is already a first-class
 * field carried from here through the staged operation and the draft into the bound record —
 * and why inherited omissions follow automatically: CJ-4.2 unions a consumed producer's
 * omissions at bind regardless of disposition, so a replaced block's source messages stay
 * omitted exactly as a carried block's do.
 *
 * §4.4 removed the boundary auto-carry that used to run after the expansion loop. A block
 * named as a range boundary is now carried only if the author wrote its placeholder, and is
 * otherwise rejected by `validateSummaryPlaceholders` before reaching here.
 */
export function injectBlockPlaceholders(
    summary: string,
    placeholders: ParsedBlockPlaceholder[],
    summaryByBlockId: ReadonlyMap<number, CompressSummary>,
    replaceBlockIds: readonly number[] = [],
): InjectedSummaryResult {
    let cursor = 0
    let expanded = summary
    const consumed: number[] = []
    const consumedSeen = new Set<number>()

    if (placeholders.length > 0) {
        expanded = ""
        for (const placeholder of placeholders) {
            const target = summaryByBlockId.get(placeholder.blockId)
            if (!target) {
                throw new Error(
                    `Compressed block not found: ${formatBlockPlaceholder(placeholder.blockId)}`,
                )
            }

            expanded += summary.slice(cursor, placeholder.startIndex)
            expanded += restoreStoredCompressedSummary(target.summary)
            cursor = placeholder.endIndex

            if (!consumedSeen.has(placeholder.blockId)) {
                consumedSeen.add(placeholder.blockId)
                consumed.push(placeholder.blockId)
            }
        }

        expanded += summary.slice(cursor)
    }

    // A replaced block is consumed without its text being carried. Order is deliberate: the
    // carried blocks are appended first so `consumedBlockIds` reads in authored-summary order
    // then replace-list order, which is stable and reproducible for the bound record.
    for (const blockId of replaceBlockIds) {
        if (consumedSeen.has(blockId)) continue
        consumedSeen.add(blockId)
        consumed.push(blockId)
    }

    return {
        expandedSummary: expanded,
        consumedBlockIds: consumed,
    }
}

/**
 * CP-033 §4.7 — the authored summary with every block placeholder removed.
 *
 * This is what the agent actually WROTE, as distinct from what expansion produced. The effect
 * guard needs the distinction: a summary consisting of nothing but `(b3)` expands into a large
 * body while contributing no synthesis of its own, and it is the authored remainder — not the
 * expanded size — that says whether anything new was said.
 */
export function authoredBodyWithoutPlaceholders(
    summary: string,
    placeholders: ParsedBlockPlaceholder[],
): string {
    if (placeholders.length === 0) {
        return summary.trim()
    }
    let out = ""
    let cursor = 0
    for (const placeholder of placeholders) {
        out += summary.slice(cursor, placeholder.startIndex)
        cursor = placeholder.endIndex
    }
    out += summary.slice(cursor)
    return out.trim()
}

export function allocateBlockId(summaries: CompressSummary[]): number {
    if (summaries.length === 0) {
        return 1
    }

    let max = 0
    for (const summary of summaries) {
        if (summary.blockId > max) {
            max = summary.blockId
        }
    }
    return max + 1
}

export function addCompressedBlockHeader(blockId: number, summary: string): string {
    const header = formatCompressedBlockHeader(blockId)
    const footer = formatCompressedBlockFooter(blockId)
    const body = summary.trim()
    if (body.length === 0) {
        return `${header}\n${footer}`
    }
    return `${header}\n${body}\n\n${footer}`
}

export function upsertCompressedSummary(
    summaries: CompressSummary[],
    blockId: number,
    anchorMessageId: string,
    summary: string,
    consumedBlockIds: number[],
): CompressSummary[] {
    const consumed = new Set(consumedBlockIds)
    const next = summaries.filter((s) => !consumed.has(s.blockId))
    next.push({
        blockId,
        anchorMessageId,
        summary,
    })
    return next
}

/**
 * EX-4 — recognize ALL FOUR historical stored-block wrapper forms, `block` included.
 *
 * The pattern formerly read `(?: section)?(?: b\d+)?`, which matched `[Compressed
 * conversation]`, `[Compressed conversation section]` and the current `[Compressed
 * conversation bN]` — but NOT `[Compressed conversation block]`, which is still the exported
 * `COMPRESS_SUMMARY_PREFIX` (`messages/utils.ts:8`) and is the historical stored form.
 *
 * Nothing was lost when it missed: re-compressing such a block transcluded its old wrapper
 * into the new summary as ordinary body text, which is scaffolding accretion rather than
 * corruption — and is why the defect survived unnoticed. It stops being cosmetic under this
 * CP because replay reads stored summary bytes on EVERY derivation, so an unstripped wrapper
 * would accrete once per restacking and become part of the exact bytes replay reads
 * thereafter.
 *
 * `block bN` is admitted by the same alternation, because the two qualifiers are
 * independent and that combination is a real stored form.
 */
const STORED_BLOCK_WRAPPER =
    /^\s*\[Compressed conversation(?: section| block)?(?: b\d+)?\]/i

function restoreStoredCompressedSummary(summary: string): string {
    const headerMatch = summary.match(STORED_BLOCK_WRAPPER)
    if (!headerMatch) {
        return summary
    }

    const afterHeader = summary.slice(headerMatch[0].length)
    const withoutLeadingBreaks = afterHeader.replace(/^(?:\r?\n)+/, "")
    return withoutLeadingBreaks
        .replace(/(?:\r?\n)*<icm-id>b\d+<\/icm-id>\s*$/i, "")
        .replace(/(?:\r?\n)+$/, "")
}

// `injectBoundarySummaryIfMissing` and its `mergeWithSpacing` helper were REMOVED by CP-033
// §4.4. They implemented the boundary auto-carry: a block named as `startId`/`endId` whose
// placeholder the author omitted had its stored body silently prepended or appended to the
// summary and was recorded as consumed. Nothing disclosed this — not the tool description, not
// `system.md`, not the error text — so the block's identity was consumed on an act the agent
// never authored, and `compress.md`'s claim that in-range blocks must be referenced was false
// for exactly the boundary case. `validateSummaryPlaceholders` now rejects an unhandled block
// wherever it sits, so nothing can reach an auto-carry path and none exists.
//
// Do not restore these as a convenience: the exemption is the controlling dependency of
// CP-038's EX-1b decline (§2.12), which declined to DISCLOSE the exemption on the grounds that
// this CP removes it. Reinstating the behavior silently reopens a prompt-truth question that
// was closed structurally rather than textually.

/**
 * CP-ctx-063 C3 — the `Compress failed: … This call staged nothing and did not change your queue.` frame lives HERE, not in each arm.
 *
 * Compress's other refusals all carry that frame (`compress.ts:654`, `:685`, `:690`, `:747`,
 * `:798` — every occurrence of it). The placeholder arms emitted a bare fragment, so an agent
 * could not tell from the text whether anything had been applied.
 *
 * It cannot live in the arms: this function joins two or more issues as `- `-prefixed lines, so a
 * per-arm frame would repeat both the prefix and the suffix on EVERY line of a combined refusal.
 * Framing at the assembler renders it exactly once at either cardinality.
 *
 * The `frame` parameter is optional because the two BOUNDARY-RESOLUTION call sites (`:191`,
 * `:213`) must keep throwing byte-identical strings — those belong to the successor
 * observability CP, not this one. That property is pinned in `cp063-block-carry-grammar.test.ts`.
 */
function throwCombinedIssues(issues: string[], frame?: { prefix: string; suffix: string }): never {
    const body = issues.length === 1 ? issues[0] : issues.map((issue) => `- ${issue}`).join("\n")
    if (!frame) {
        throw new Error(body)
    }

    const sep = issues.length === 1 ? " " : "\n"
    throw new Error(`${frame.prefix}${sep}${body}${sep}${frame.suffix}`)
}

/**
 * CP-040 §3.1.1 / §4.3 — the positive async Task-return classifier.
 *
 * ICM cannot see async Task callbacks today because they arrive as all-synthetic user messages
 * and every ICM selector treated "all-synthetic" as "ICM's own". CP-040 §0.2 repaired the
 * VISIBILITY half (lane 4a, `isVisibleHostUserMessage`). This module supplies the second half:
 * deciding, positively, that a given visible host user part IS an async Task return — which is
 * what lets ICM account it as a tool output and, at Tier B, expose its body as an operative
 * region.
 *
 * THE ORDERING IS THE DESIGN, and it is encoded in the signatures below (§4.3): no step takes as
 * a parameter anything a later step produces. An earlier revision of the CP was circular —
 * candidates lacking producer evidence were discarded BEFORE pairing, while under DD-10B the
 * pairing IS half the evidence. The three steps break that circle:
 *
 *   1. `admitStructuralCandidate` — decidable from the candidate ALONE. Consults no correlation
 *      and no producer evidence, and never asks who produced anything.
 *   2. `deriveAsyncTaskEpisodePairings` — correlation over the raw host snapshot, consuming
 *      step 1's admitted set. One-to-one, fail-closed on zero or many.
 *   3. `classifyAsyncTaskReturnPart` — CONSTRUCTS the witness as the derived conjunction of 1
 *      and 2. `CooperativePluginWitness` appears in the return type, never in a parameter.
 *
 * TRUST BOUNDARY (DD-10B, §3.1.1). The conjunction is an ADMISSION WITNESS, not proof of origin.
 * A cooperative-chain actor — another plugin, ACP, or a public prompt caller with session access
 * — that reproduces the envelope bytes exactly AND coincides with a real unmatched Task start
 * WILL be admitted, and will consume that pairing; the genuine later callback then finds zero
 * unmatched starts and fails closed. That residual is accepted and single-homed at CP-040
 * §3.1.1. Nothing here — no name, no comment, no test — may imply origin-proven, nonforgeable,
 * or exact-origin authority. What this module actually enforces is structural and testable.
 *
 * ALL BYTE-LEVEL CLAIMS IN THIS FILE WERE BUILT FROM REAL RENDERED BYTES (§13.2), captured by
 * executing OpenCode's own `session/task-return.ts` render path at baseline `d8c23abcb`, not from
 * strings transcribed into the CP. The capture is committed at
 * `tests/fixtures/opencode-task-return-envelopes.json` and is the golden the tests assert
 * against. A template-vs-template comparison passes while both are wrong together — which is
 * exactly how the pre-Revision-8 classifier came to match nothing.
 */

import { createHash } from "node:crypto"
import { classifyV2Callbacks, nativeCallbackSpan, type NativeCallbackOperands } from "../host/v2/async"
import type { TextPart } from "@opencode-ai/sdk/v2"
import type { WithParts } from "../state"
import { stableCanonicalJson } from "../state/fingerprints"
import type {
    AuthoredMutationKey,
    CommitBoundary,
    DeepReadonly,
    DerivedCompressionView,
    MatrixOperation,
    OperationClassification,
    RawMessageIndex,
} from "../state/types"
import { REMOVED_TOOL_OUTPUT_REPLACEMENT, commitSurvives } from "./active-representation"
import { stripIcmMessageIdTags } from "./utils"

/* ------------------------------------------------------------------------------------------ *
 * Envelope grammar — read off the render path, never grepped.
 * ------------------------------------------------------------------------------------------ */

/**
 * `renderOutput` assembles a line array and `join("\n")`s it
 * (`opencode_main/packages/opencode/src/session/task-return.ts:240-248`):
 *
 *   `<task id="…" state="…">`                      always
 *   `<summary>…</summary>`                          only when a `summary` argument is passed,
 *                                                   which NO terminal caller does (`:242`)
 *   `<task_prior_output>` / interior / `</…>`       three lines, only when `priorOutput !==
 *                                                   undefined` AND state ∈ {error, cancelled}
 *   `<tag>` / text / `</tag>` / `</task>`
 *
 * The body tag is computed at `:235`: `running` → `task_status`, `completed` → `task_result`,
 * EVERYTHING ELSE → `task_error`. So state → tag is NOT a bijection: `error` and `cancelled`
 * share `task_error`, which is why the STATE literal rather than the TAG is what discriminates
 * the three terminal templates.
 */
export const ASYNC_CALLBACK_STATES = ["completed", "error", "cancelled"] as const
export type AsyncCallbackState = (typeof ASYNC_CALLBACK_STATES)[number]

/** The two body tags a TERMINAL callback can carry. `task_status` is `running` — a synchronous
 *  tool output that takes the ordinary compound-ref path (§3.2) and is never a callback. */
export const ASYNC_CALLBACK_REGION_TAGS = ["task_result", "task_error"] as const
export type AsyncCallbackRegionTag = (typeof ASYNC_CALLBACK_REGION_TAGS)[number]

/**
 * THE EXPOSED SET — the region tags this class offers as compound-ref fragments (§3.2).
 *
 * It is deliberately NOT every element the envelope can carry. `task` is the envelope itself,
 * `summary` never appears on a terminal callback, `task_status` belongs to a `running` render that
 * already has a CallID-keyed address, and `task_prior_output`'s presence DECLINES the whole target.
 * Exposure is a decision, so the set is written out rather than derived from the parse template —
 * an implementation that derived it would expose all of them.
 *
 * CP-040 §3.2 attaches a NORMATIVE CONSTRAINT to this set: no member may match the CallID-fragment
 * production, or it would be silently read as a CallID fragment. The check is
 * `exposedRegionTagsAreWellFormed` in `ref-grammar`, asserted over THIS constant.
 *
 * D-11 WIDENED THAT PRODUCTION to six-or-more, so the constraint BINDS MORE THAN IT DID, not less:
 * a bare-alphanumeric tag of any length at or above the floor now collides, where the retired
 * ceiling let a nine-character one through. Today's tags pass on the character class — each one
 * carries an underscore — which is the count that survives the widening.
 *
 * THE PRODUCTION IS DELIBERATELY NOT RESTATED HERE. This comment previously spelled it out as a
 * regex literal, and that literal is exactly what went stale when the bound moved; `ref-grammar`
 * is the single home, and a prose copy is a second definition that cannot be kept honest.
 */
export const EXPOSED_ASYNC_REGION_TAGS: readonly string[] = ASYNC_CALLBACK_REGION_TAGS

export const bodyTagForState = (state: AsyncCallbackState): AsyncCallbackRegionTag =>
    state === "completed" ? "task_result" : "task_error"

/**
 * The three terminal templates (§4.3), MUTUALLY EXCLUSIVE BY CONSTRUCTION. The `state="…"`
 * literal differs across all three, so they partition the space with no precedence rule.
 *
 * `childSessionId` is a CORRELATED TRUSTED FIELD wherever authority depends on it: step 3
 * re-derives the region using the id read from the SOURCE TASK PART's metadata (§3.1.1 step 2),
 * never the id the candidate claims. Step 1 necessarily parses the candidate's own claimed id —
 * it has nothing else — but that claim is load-bearing for NOTHING: step 2 requires it to equal
 * the trusted metadata id, and step 3 rebuilds the template from the trusted value.
 */
export const callbackEnvelopePrefix = (childSessionId: string, state: AsyncCallbackState): string =>
    `<task id="${childSessionId}" state="${state}">\n<${bodyTagForState(state)}>\n`

export const callbackEnvelopeSuffix = (state: AsyncCallbackState): string =>
    `\n</${bodyTagForState(state)}>\n</task>`

/**
 * The DECLINE discriminator (§4.3, user-ratified 2026-08-19) — a prefix test, deliberately not a
 * parse.
 *
 * When a prior output is present the envelope carries TWO variable-length holes separated by a
 * delimiter the first hole can itself contain: `task_prior_output`'s interior is a COMPLETE
 * nested `<task …>…</task>` envelope, to unbounded depth. A two-hole end-anchored template is not
 * self-disambiguating — greedy and lazy matching split it differently and neither is correct in
 * general. A mis-parse here is a WRONG BYTE RANGE FOR A MUTATION (§12.2 `[F-9]`), not a silent
 * no-op, so CP-040 declines the shape rather than parsing it.
 *
 * Only `error` and `cancelled` can carry prior output (`task-return.ts:236-239`). A `completed`
 * envelope with `<task_prior_output>` is not producible by the render path, so it is an ordinary
 * fail-closed REJECT rather than a decline.
 */
export const declinedPriorOutputPrefix = (
    childSessionId: string,
    state: Extract<AsyncCallbackState, "error" | "cancelled">,
): string => `<task id="${childSessionId}" state="${state}">\n<task_prior_output>\n`

/** The one-line stub a NOTIFICATION-OWNING Task start renders (§3.1.1 step 2). `background.extend()`
 *  returns the same child/background metadata but an `Async task updated` stub and does NOT own the
 *  original notifier, so the summary literal is the discriminator. */
export const taskStartStubPrefix = (childSessionId: string): string =>
    `<task id="${childSessionId}" state="running">\n<summary>Async task started</summary>\n`

/* ------------------------------------------------------------------------------------------ *
 * Step 1 — structural admission
 * ------------------------------------------------------------------------------------------ */

export type ParsedCallbackEnvelope = {
    /** The id the CANDIDATE claims. Authoritative for nothing; step 2 requires it to equal the
     *  source Task part's trusted metadata id, and step 3 rebuilds from that trusted value. */
    readonly claimedChildSessionId: string
    readonly state: AsyncCallbackState
    readonly bodyTag: AsyncCallbackRegionTag
    /** Body slice offsets within the raw candidate text, fixed BY THE TEMPLATE — never searched
     *  for. An implementation that instead scanned the validated body for a region's tag would
     *  reintroduce exactly the vector this construction closes (§4.3). */
    readonly bodyStart: number
    readonly bodyEnd: number
}

/** Stable reject reasons. `DECLINED_PRIOR_OUTPUT` is the DECLINE — a third outcome that is
 *  neither a positive nor an ordinary negative (§10.3). It rides the `rejected` arm's `reason`
 *  field, which is what keeps §4.3's two-arm signature exactly as specified while leaving the
 *  decline distinguishable: §4.3 states a declined callback "classifies as `not-classified` for
 *  BODY purposes only", and §6.6.2's decline reject keys on this constant rather than emitting a
 *  bare not-found. A declined callback is NOT a failed one — it keeps its `<icm-id>`, is visible,
 *  is correctly accounted, and stays message-scale compressible. */
export const DECLINED_PRIOR_OUTPUT = "declined-prior-output"

export type StructuralAdmission =
    | { kind: "admitted"; envelope: ParsedCallbackEnvelope }
    | { kind: "rejected"; reason: string }

const HEADER_ID_OPEN = '<task id="'
const HEADER_STATE_OPEN = '" state="'
const HEADER_CLOSE = '">'

const isTerminalState = (value: string): value is AsyncCallbackState =>
    (ASYNC_CALLBACK_STATES as readonly string[]).includes(value)

/**
 * Structural-only PartID check. "Well-formed, NOT durable" (§3.1.1 step 1): durability cannot be
 * decided from the candidate, and an ID-shaped field is not persistence evidence. §3.1.2 rule 2
 * makes persistence-membership a SEPARATE gate that runs before actionable addressability is
 * granted — never a precondition of this step. OpenCode mints part IDs as `prt` + descending
 * identifier (`opencode/src/id/id.ts:10`).
 *
 * CP-ctx-074 §2.15 (M3d): a v2 row has no host part IDs. A v1 callback imported into v2 is a
 * synthetic row whose one text part carries the ID ICM's own row mapper gave it and recorded as
 * that row's `textPartID` (host/v2/evidence.ts `mapSourceRow`). Only that exact ID, on a message
 * carrying those host facts for its own row, is admitted; the v1 host path is unchanged, and
 * correlation (step 2) still requires the matching background launch.
 */
const hasWellFormedPartId = (value: unknown, message?: WithParts): value is string =>
    typeof value === "string" &&
    ((value.startsWith("prt_") && value.length > "prt_".length) ||
        (message?.host?.row.type === "synthetic" &&
            message.host.row.id === message.info.id &&
            value === message.host.row.textPartID))

/**
 * Match a candidate's whole text against ONE template, END-ANCHORED, and return the single body
 * hole. Returns `null` when it does not match.
 *
 * THE LENGTH GUARD IS LOAD-BEARING, and it closes a case the render path cannot produce but an
 * adversarial or truncated input can. `<task id="X" state="completed">\n<task_result>\n</task_result>\n</task>`
 * — a callback whose body line is MISSING entirely — satisfies `startsWith(prefix)` and
 * `endsWith(suffix)` while the two OVERLAP by one byte (the single `\n` serves both). Without the
 * guard the slice would silently yield an empty body for a malformed envelope. With it, the
 * candidate fails closed, which is the §10.3 "truncated tags" negative.
 */
export const matchCallbackEnvelope = (
    text: string,
    childSessionId: string,
    state: AsyncCallbackState,
    row?: NonNullable<WithParts["host"]>["row"],
): { bodyStart: number; bodyEnd: number } | null => {
    // Native input adaptation requires explicit raw-row evidence and agreement with
    // the classified episode. The three-argument legacy grammar is unchanged.
    if (row?.type === "synthetic" && row.metadata?.source === "subagent") {
        if (row.metadata.state !== state || (row.metadata.childID !== undefined && row.metadata.childID !== childSessionId))
            return null
        // Core cleans source text, including the header, but keeps raw description metadata.
        return nativeCallbackSpan({
            ...row,
            description: typeof row.description === "string" ? stripIcmMessageIdTags(row.description) : row.description,
            metadata: { ...row.metadata, childID: childSessionId },
        }, text)
    }
    const prefix = callbackEnvelopePrefix(childSessionId, state)
    const suffix = callbackEnvelopeSuffix(state)
    if (text.length < prefix.length + suffix.length) return null
    if (!text.startsWith(prefix)) return null
    if (!text.endsWith(suffix)) return null
    return { bodyStart: prefix.length, bodyEnd: text.length - suffix.length }
}

/**
 * Step 1 (§3.1.1, §4.3). Every check here is decidable FROM THE CANDIDATE ALONE — that property
 * is what makes the three-step ordering acyclic.
 */
export const admitStructuralCandidate = (message: WithParts, part: any): StructuralAdmission => {
    if (message?.info?.role !== "user") return { kind: "rejected", reason: "not-user-role" }

    const parts = Array.isArray(message.parts) ? message.parts : []
    // FIRST-PART CONSTRAINT, and it is AUTHORITY-CRITICAL (§4.3). Text/plain expansion inserts a
    // fixed synthetic Read wrapper BEFORE its bare synthetic `result.output`
    // (`session/prompt.ts:905-926`), so attached file content that is byte-identical to a real
    // callback envelope cannot acquire body-mutation authority. Requiring merely the "last part"
    // would NOT close that vector — the bare expansion output is later than its wrapper.
    if (parts.length === 0 || parts[0] !== part) return { kind: "rejected", reason: "not-first-part" }

    if (part?.type !== "text") return { kind: "rejected", reason: "not-text-part" }
    if (!hasWellFormedPartId(part.id, message)) return { kind: "rejected", reason: "malformed-part-id" }
    if (part.synthetic !== true) return { kind: "rejected", reason: "not-synthetic" }
    if (part.ignored) return { kind: "rejected", reason: "ignored-part" }

    const text = typeof part.text === "string" ? part.text : ""
    const firstNewline = text.indexOf("\n")
    if (firstNewline < 0) return { kind: "rejected", reason: "no-envelope-header" }

    // Parse the HEADER LINE ONLY, by explicit slicing. Deliberately not a regex over the whole
    // text: `renderOutput()` interpolates the child text without escaping it, so the body can
    // contain tag-looking text and a first-match scan is steerable by body content (§4.3).
    const header = text.slice(0, firstNewline)
    if (!header.startsWith(HEADER_ID_OPEN)) return { kind: "rejected", reason: "no-envelope-header" }
    if (!header.endsWith(HEADER_CLOSE)) return { kind: "rejected", reason: "no-envelope-header" }

    const stateOpenAt = header.indexOf(HEADER_STATE_OPEN, HEADER_ID_OPEN.length)
    if (stateOpenAt < 0) return { kind: "rejected", reason: "no-envelope-header" }

    const claimedChildSessionId = header.slice(HEADER_ID_OPEN.length, stateOpenAt)
    const rawState = header.slice(stateOpenAt + HEADER_STATE_OPEN.length, header.length - HEADER_CLOSE.length)
    // A quote in either extracted field means the header is not the single unambiguous
    // `<task id="X" state="S">` shape the render path emits. Host session IDs are minted
    // alphanumerically so this is unreachable on the real path; it closes the ambiguity anyway,
    // and step 2's equality against trusted metadata closes it a second time.
    if (claimedChildSessionId.length === 0 || claimedChildSessionId.includes('"')) {
        return { kind: "rejected", reason: "malformed-session-id" }
    }
    if (rawState.includes('"')) return { kind: "rejected", reason: "malformed-state" }

    // `running` lands here and is rejected: a `<task_status>` body is a SYNCHRONOUS tool output
    // and takes the ordinary compound-ref path (§3.2), never the callback path.
    if (!isTerminalState(rawState)) return { kind: "rejected", reason: "non-terminal-state" }

    // The DECLINE, before the template test. Only error/cancelled can carry prior output; a
    // `completed` envelope carrying it is not producible and falls through to an ordinary reject.
    if (rawState === "error" || rawState === "cancelled") {
        if (text.startsWith(declinedPriorOutputPrefix(claimedChildSessionId, rawState))) {
            return { kind: "rejected", reason: DECLINED_PRIOR_OUTPUT }
        }
    }

    // With the prior-output shapes declined, EXACTLY ONE variable hole remains — so this stays
    // unambiguous even when the body itself contains `<task_result>`, `</task_result>`,
    // `<task_error>`, a `task_evidence=` line, a `<task_warning>` element, newlines, or a
    // complete lookalike envelope. A state/tag mismatch (a `cancelled` carrying `<task_result>`,
    // a `completed` carrying `<task_error>`) fails here, because the expected tag is DERIVED from
    // the parsed state rather than read from the text.
    const matched = matchCallbackEnvelope(text, claimedChildSessionId, rawState)
    if (!matched) return { kind: "rejected", reason: "envelope-mismatch" }

    return {
        kind: "admitted",
        envelope: {
            claimedChildSessionId,
            state: rawState,
            bodyTag: bodyTagForState(rawState),
            bodyStart: matched.bodyStart,
            bodyEnd: matched.bodyEnd,
        },
    }
}

/* ------------------------------------------------------------------------------------------ *
 * Step 2 — correlation over the raw host snapshot
 * ------------------------------------------------------------------------------------------ */

export type RawBackgroundTaskStart = {
    readonly callId: string
    readonly childSessionId: string
    readonly parentSessionId: string
    /** The source Task's own `state.input.description`. Retained as diagnostic provenance. It is
     *  NOT a correlation conjunct — see `deriveAsyncTaskEpisodePairings`. */
    readonly description: string
    /** Position in the supplied snapshot: message index, then part index. */
    readonly position: number
}

/**
 * Candidate source parts that are chronologically plausible for a child session but have NOT
 * reached the finalized notification-owning form. Their only role is the fast-callback race
 * (§4.3): they distinguish `retryable` from a permanent negative.
 */
export type RawUnfinalizedTaskSource = {
    readonly callId: string
    readonly childSessionId: string
    readonly position: number
}

export type RawBackgroundTaskIndex = {
    readonly startsByChildSessionId: ReadonlyMap<string, readonly RawBackgroundTaskStart[]>
    readonly unfinalizedByChildSessionId: ReadonlyMap<string, readonly RawUnfinalizedTaskSource[]>
}

const positionOf = (messageIndex: number, partIndex: number): number => messageIndex * 100000 + partIndex

/**
 * Build the step-2 correlation index over a RAW host snapshot.
 *
 * Scan the pre-management host snapshot, not the already-filtered/model-presented view (§4.3,
 * *Correlation fallback*). ICM's transforms do not remove OpenCode raw history, so an
 * ICM-compressed prior Task remains available for correlation. Where a caller can only supply the
 * presented view, an absent notification owner yields `not-classified` — fail-closed, and the
 * cost is missed relief on one target rather than an unaudited mutation.
 *
 * This deliberately builds NO type named for producer evidence. `ProducerEvidenceIndex` is
 * DELETED, not redefined (§3.1.1): it was a parameter that encoded the circular ordering, and its
 * name asserted the origin claim DD-10B disclaims. Names are schema — a type called
 * `ProducerEvidenceIndex` reads as an oracle no matter what its definition says.
 */
export const buildRawBackgroundTaskIndex = (messages: readonly WithParts[]): RawBackgroundTaskIndex => {
    const starts = new Map<string, RawBackgroundTaskStart[]>()
    const unfinalized = new Map<string, RawUnfinalizedTaskSource[]>()

    messages.forEach((message, messageIndex) => {
        const parentSessionId = (message?.info as any)?.sessionID
        const parts = Array.isArray(message?.parts) ? message.parts : []
        parts.forEach((part: any, partIndex: number) => {
            if (part?.type !== "tool" || part?.tool !== "task") return
            const state = part.state
            const metadata = state?.metadata
            const position = positionOf(messageIndex, partIndex)
            const sessionId = metadata?.sessionId
            const jobId = metadata?.jobId

            // A NOTIFICATION-OWNING source (§3.1.1 step 2). Every conjunct is read from the SOURCE
            // part, never from the candidate — which is what defeats a metadata-only forgery.
            const finalized =
                state?.status === "completed" &&
                metadata?.background === true &&
                typeof sessionId === "string" &&
                sessionId.length > 0 &&
                typeof jobId === "string" &&
                // `metadata.sessionId === metadata.jobId` is ESTABLISHED at this baseline, not
                // assumed: Task calls `background.start({id: nextSession.id})`, `BackgroundJob.start()`
                // uses the supplied `input.id` verbatim as `info.id`, and `backgroundResult()` writes
                // `jobId: info.id` while Task metadata writes `sessionId: nextSession.id`
                // (`tool/task.ts:574-576,625-627,1073-1088`).
                sessionId === jobId &&
                typeof metadata?.parentSessionId === "string" &&
                metadata.parentSessionId === parentSessionId &&
                typeof state?.output === "string" &&
                // The started/promote stub, NOT `Async task updated`. `background.extend()` returns
                // the same child/background metadata but an updated stub and does not own the
                // original notifier (`tool/task.ts:597-623`). Anchored at the head of the output so
                // the summary literal is what discriminates.
                state.output.startsWith(taskStartStubPrefix(sessionId))

            if (finalized) {
                const list = starts.get(sessionId) ?? []
                list.push({
                    callId: typeof part.callID === "string" ? part.callID : "",
                    childSessionId: sessionId,
                    parentSessionId,
                    description: typeof state?.input?.description === "string" ? state.input.description : "",
                    position,
                })
                starts.set(sessionId, list)
                return
            }

            // FAST-CALLBACK RACE (§4.3). A Task part whose metadata already names this child
            // session but whose STATUS IS STILL NONTERMINAL. `ctx.metadata()` records
            // `parentSessionId`/`sessionId` early (`tool/task.ts:574-585`), well before `jobId`
            // and the started stub land together with the tool result, so an in-flight part
            // naming this child session is exactly the shape the race produces.
            //
            // NARROW DELIBERATELY, and this is the distinction that matters: "not yet finalized"
            // is NOT the same as "finalized and disqualified." A COMPLETED start carrying
            // `background: false`, an `Async task updated` stub, a `sessionId !== jobId`
            // disagreement, or a foreign `parentSessionId` is a DECIDED negative — it has
            // finalized, and it finalized wrong. §4.3 says so directly: a source that "finalizes
            // inconsistently, disappears, or leaves zero/multiple owners" transitions to ordinary
            // fail-closed. An earlier draft of this predicate admitted every non-qualifying part
            // as "unfinalized", which converted eight §10.3 fail-closed negatives into permanent
            // `retryable` — a candidate that would never resolve, reported as one that might.
            const status = state?.status
            const inFlight = status === undefined || status === "pending" || status === "running"
            if (!inFlight) return
            // A part whose metadata already names a DIFFERENT parent session is out of scope
            // entirely, in flight or not.
            if (typeof metadata?.parentSessionId === "string" && metadata.parentSessionId !== parentSessionId) return
            const claimed = typeof sessionId === "string" && sessionId.length > 0 ? sessionId : jobId
            if (typeof claimed !== "string" || claimed.length === 0) return
            const pending = unfinalized.get(claimed) ?? []
            pending.push({
                callId: typeof part.callID === "string" ? part.callID : "",
                childSessionId: claimed,
                position,
            })
            unfinalized.set(claimed, pending)
        })
    })

    return { startsByChildSessionId: starts, unfinalizedByChildSessionId: unfinalized }
}

export type DerivedAsyncEpisodePairing =
    | {
          kind: "paired"
          sourceTaskCallId: string
          childSessionId: string
          parentSessionId: string
      }
    | { kind: "retryable"; reason: "source-task-not-finalized" }
    | { kind: "unpaired"; reason: "none" | "ambiguous" }

/** A step-1 admission carried into step 2, with the snapshot position that orders it. */
export type AdmittedCallback = {
    readonly partId: string
    readonly messageId: string
    readonly parentSessionId: string
    readonly position: number
    readonly envelope: ParsedCallbackEnvelope
}

/**
 * Step 2 (§3.1.1, §4.3) — ONE-TO-ONE EPISODE PAIRING.
 *
 * Process admitted callbacks in raw chronology. Between the previous derived callback for that
 * child session (or session start) and the current callback, require EXACTLY ONE unmatched
 * notification-owning start; pair it and consume that source. Zero or two-or-more FAIL CLOSED.
 *
 * ── CP DEFECT, corrected here and recorded in the CP (Rev 12) ──────────────────────────────
 * CP-040 §3.1.1 step 2 and §4.3 both make `part.state.input.description` "an exact string equal
 * to THE CALLBACK DESCRIPTION" a required conjunct, and §4.3 keys the pairing on
 * `(childSessionId, description)`. **A callback carries no description.** Verified at OpenCode
 * `d8c23abcb`: `injectBackgroundResult` submits `parts: [{type:"text", synthetic:true, text}]`
 * with no title, metadata or description (`tool/task.ts:740-758`), the `TextPart` schema has no
 * such field, and the `UserMessage` schema has none either (`schema/src/v1/session.ts:383-405`).
 * The conjunct is therefore not merely undecidable — it is unsatisfiable by absence, and a
 * literal implementation would classify NOTHING. That is the silent-inertness signature (§12.2)
 * and precisely the class of failure that made the pre-Revision-8 templates match nothing.
 *
 * The correction is to key on `childSessionId` alone. It is STRICTLY MORE FAIL-CLOSED than the
 * stated rule, not looser: where two same-child starts differ only by description, the
 * description key would have paired one and this rule sees two and fails closed. Every negative
 * §10.3 states is preserved, and the description is still captured on the start for diagnostics.
 * ───────────────────────────────────────────────────────────────────────────────────────────
 *
 * Tier A persists NO pairing registry. A durable Tier-B record may retain `sourceTaskCallId` as
 * integrity evidence, but replay accepts it only when it equals the freshly derived pairing.
 */
export const deriveAsyncTaskEpisodePairings = (
    _messages: readonly WithParts[],
    admitted: ReadonlyMap<string, AdmittedCallback>,
    priorTasks: RawBackgroundTaskIndex,
): ReadonlyMap<string, DerivedAsyncEpisodePairing> => {
    const result = new Map<string, DerivedAsyncEpisodePairing>()

    const ordered = Array.from(admitted.values()).sort((a, b) => a.position - b.position)
    const consumed = new Set<string>()
    /** Per child session: the position of the previous derived callback, which opens the window
     *  the next callback's source must fall inside. */
    const windowStart = new Map<string, number>()

    for (const callback of ordered) {
        const childSessionId = callback.envelope.claimedChildSessionId
        const from = windowStart.get(childSessionId) ?? -1
        const candidates = (priorTasks.startsByChildSessionId.get(childSessionId) ?? []).filter(
            (start) =>
                start.position > from &&
                // "it precedes the callback"
                start.position < callback.position &&
                start.parentSessionId === callback.parentSessionId &&
                !consumed.has(start.callId || `@${start.position}`),
        )

        if (candidates.length === 1) {
            const source = candidates[0]
            consumed.add(source.callId || `@${source.position}`)
            windowStart.set(childSessionId, callback.position)
            result.set(callback.partId, {
                kind: "paired",
                sourceTaskCallId: source.callId,
                childSessionId,
                parentSessionId: source.parentSessionId,
            })
            continue
        }

        if (candidates.length > 1) {
            // Two or more eligible owners: ambiguous, and PERMANENT for this snapshot.
            result.set(callback.partId, { kind: "unpaired", reason: "ambiguous" })
            continue
        }

        // Zero finalized owners. Before calling it permanent, check the race: exactly one
        // chronologically plausible preceding source that has not finalized yet.
        const pending = (priorTasks.unfinalizedByChildSessionId.get(childSessionId) ?? []).filter(
            (source) => source.position > from && source.position < callback.position,
        )
        if (pending.length === 1) {
            // NOT a permanent negative. No authority is granted, no Tier-B record is persisted,
            // and a later fresh snapshot may classify. If the source finalizes inconsistently,
            // disappears, or leaves zero/multiple owners, it becomes ordinary fail-closed.
            result.set(callback.partId, { kind: "retryable", reason: "source-task-not-finalized" })
            continue
        }

        result.set(callback.partId, { kind: "unpaired", reason: "none" })
    }

    return result
}

/* ------------------------------------------------------------------------------------------ *
 * Step 3 — classification, which CONSTRUCTS the witness
 * ------------------------------------------------------------------------------------------ */

/**
 * The derived conjunction of steps 1 and 2. Constructed AFTER both succeed and never an input to
 * either — that placement is the whole reason the ordering is acyclic (§3.1.1 step 3).
 *
 * `trustBoundary` is a LITERAL, not a variable: there is one boundary and the field records which.
 */
export type CooperativePluginWitness = {
    readonly parentSessionId: string
    readonly parentMessageId: string
    readonly partId: string
    readonly childSessionId: string
    readonly sourceTaskCallId: string
    readonly canonicalTextSha256: string
    readonly pairing: "one-to-one"
    readonly trustBoundary: "cooperative-plugin"
}

export type AsyncTaskReturnClassification = {
    readonly kind: "async-task-return"
    readonly state: AsyncCallbackState
    /** The single exposed region's tag — `task_result` for `completed`, `task_error` for both
     *  `error` and `cancelled`. ONE MATCH, ONE REGION: with the two-hole prior-output shapes
     *  declined, every callback CP-040 classifies has exactly one addressable region. */
    readonly regionTag: AsyncCallbackRegionTag
    readonly childSessionId: string
    readonly sourceTaskCallId: string
    /** Body offsets read off the validated parse — fixed by the template, never searched for. */
    readonly bodyStart: number
    readonly bodyEnd: number
}

export type AsyncTaskReturnClassificationResult =
    | { kind: "classified"; value: AsyncTaskReturnClassification; witness: CooperativePluginWitness }
    | { kind: "retryable"; reason: "source-task-not-finalized" }
    | { kind: "not-classified"; reason: string }

/**
 * `canonicalTextSha256`'s DOMAIN IS PINNED, AND THE PIN IS LOAD-BEARING (§3.1.1 step 3).
 *
 * The hash is taken over the RAW structurally-admitted callback bytes — precisely what step 1
 * admitted from the fresh raw snapshot — and NEVER over a managed canonical body, whose text is
 * the ACTIVE REPRESENTATION and therefore changes whenever ICM itself prunes or extract-distills
 * it. Hashing the managed representation would make every legitimate ICM body edit look like
 * external drift and self-trigger quarantine, disabling the capability on first use.
 *
 * WHAT THE HASH IS FOR, stated exactly because three earlier statements drifted apart: steps 1-2
 * re-run on every transform and the witness is ALWAYS re-derived from scratch. The hash is not an
 * optimization that avoids re-derivation. It is the COMPARISON BASIS AGAINST A DURABLE RECORD —
 * it answers whether the raw bytes a stored revision was authored against are still the raw bytes
 * present now (§5.4). Consuming that comparison, and the quarantine it drives, is Tier B's.
 */
export const canonicalCallbackTextSha256 = (rawText: string): string =>
    createHash("sha256").update(rawText, "utf8").digest("hex")

/**
 * Step 3 (§3.1.1, §4.3). `CooperativePluginWitness` appears in the RETURN TYPE, never in the
 * parameters — the earlier signature took it as an input, which was the circularity.
 */
export const classifyAsyncTaskReturnPart = (
    message: WithParts,
    part: any,
    derivedPairings: ReadonlyMap<string, DerivedAsyncEpisodePairing>,
): AsyncTaskReturnClassificationResult => {
    const admission = admitStructuralCandidate(message, part)
    if (admission.kind === "rejected") return { kind: "not-classified", reason: admission.reason }

    // A second callback-shaped part is ambiguous and fails the message closed (§4.3).
    // Nonmatching co-parts — appended reminders, expansion wrappers — remain byte-preserved and
    // independently governed, so only a genuine second admission counts here.
    //
    // DELIBERATELY STRICTER THAN THE CP, recorded because the comment that stood here claimed
    // otherwise. §4.3 specifies the full callback/correlation conjunction as the bar for a
    // disqualifying second part; this gate applies STEP 1 STRUCTURAL ADMISSION ALONE. Structural
    // admission is the weaker bar, so strictly more co-parts trip it: a part that looks like a
    // callback but would fail correlation still fails the whole message closed here, where the
    // CP's reading would have classified it.
    //
    // KEPT, not loosened. The divergence is entirely in the fail-closed direction, and the
    // alternative is worse in a way that matters: deciding a second part by the full conjunction
    // means running correlation on a candidate whose own identity is already in doubt, and a
    // wrong ANSWER there grants region authority over the wrong body. Refusing an ambiguous
    // message costs the agent one message-scale compress it can still perform; admitting one
    // wrongly costs a silent mis-grant. The CP is amended to match this behaviour rather than
    // the behaviour amended to match the CP.
    const parts = Array.isArray(message.parts) ? message.parts : []
    for (let i = 1; i < parts.length; i++) {
        if (admitStructuralCandidate({ ...message, parts: [parts[i]] } as WithParts, parts[i]).kind === "admitted") {
            return { kind: "not-classified", reason: "second-callback-part" }
        }
    }

    const pairing = derivedPairings.get(part.id)
    if (!pairing) return { kind: "not-classified", reason: "no-derived-pairing" }
    if (pairing.kind === "retryable") return { kind: "retryable", reason: pairing.reason }
    if (pairing.kind === "unpaired") return { kind: "not-classified", reason: `unpaired-${pairing.reason}` }

    // RE-DERIVE THE REGION FROM THE CORRELATED TRUSTED FIELD. §4.3 requires the expected prefix be
    // built from correlated trusted fields rather than read from the candidate; step 1 could only
    // parse the candidate's own claim. Step 2 already required the two to be equal, so this
    // re-validation cannot fail on the real path — which is exactly why it is safe to make the
    // TRUSTED value the one the exposed offsets are derived from.
    const rawText: string = typeof part.text === "string" ? part.text : ""
    const matched = matchCallbackEnvelope(rawText, pairing.childSessionId, admission.envelope.state)
    if (!matched) return { kind: "not-classified", reason: "trusted-id-envelope-mismatch" }

    return {
        kind: "classified",
        value: {
            kind: "async-task-return",
            state: admission.envelope.state,
            regionTag: admission.envelope.bodyTag,
            childSessionId: pairing.childSessionId,
            sourceTaskCallId: pairing.sourceTaskCallId,
            bodyStart: matched.bodyStart,
            bodyEnd: matched.bodyEnd,
        },
        witness: {
            parentSessionId: pairing.parentSessionId,
            parentMessageId: message.info.id,
            partId: part.id,
            childSessionId: pairing.childSessionId,
            sourceTaskCallId: pairing.sourceTaskCallId,
            canonicalTextSha256: canonicalCallbackTextSha256(rawText),
            pairing: "one-to-one",
            trustBoundary: "cooperative-plugin",
        },
    }
}

/* ------------------------------------------------------------------------------------------ *
 * Whole-snapshot convenience
 * ------------------------------------------------------------------------------------------ */

export type AsyncCallbackClassificationMap = ReadonlyMap<string, AsyncTaskReturnClassificationResult>

/**
 * Run all three steps over a snapshot and return, per candidate MESSAGE ID, the outcome for its
 * first part. Consumers key on message ID because a genuine callback is one message carrying
 * exactly one callback text part at index 0 (§1.4) — N terminal async Tasks yield N distinct
 * MessageIDs, never one message with N callback parts.
 *
 * Only messages that reach step 1 appear in the map at all, so an ordinary host user message is
 * absent rather than present-and-negative. Declines and fail-closed negatives ARE present, with
 * their reason, because §10.3 requires those outcomes to be distinguishable from a not-found.
 */
export const classifyAsyncCallbacks = (messages: readonly WithParts[], operands?: NativeCallbackOperands): AsyncCallbackClassificationMap => {
    const outcomes = new Map(classifyLegacyAsyncCallbacks(messages))
    for (const [id, outcome] of classifyV2Callbacks(messages, undefined, operands)) outcomes.set(id, outcome)
    return outcomes
}

const classifyLegacyAsyncCallbacks = (messages: readonly WithParts[]): AsyncCallbackClassificationMap => {
    const admitted = new Map<string, AdmittedCallback>()
    const outcomes = new Map<string, AsyncTaskReturnClassificationResult>()
    const candidates: Array<{ message: WithParts; part: any }> = []

    messages.forEach((message, messageIndex) => {
        const parts = Array.isArray(message?.parts) ? message.parts : []
        const first = parts[0]
        if (!first) return
        const admission = admitStructuralCandidate(message, first)
        if (admission.kind === "rejected") {
            // Surface only the DECLINE. An ordinary structural reject is just "not a callback"
            // and would flood the map with every host user message in the session.
            if (admission.reason === DECLINED_PRIOR_OUTPUT) {
                outcomes.set(message.info.id, { kind: "not-classified", reason: DECLINED_PRIOR_OUTPUT })
            }
            return
        }
        candidates.push({ message, part: first })
        admitted.set(first.id, {
            partId: first.id,
            messageId: message.info.id,
            parentSessionId: (message.info as any).sessionID,
            position: positionOf(messageIndex, 0),
            envelope: admission.envelope,
        })
    })

    if (candidates.length === 0) return outcomes

    const pairings = deriveAsyncTaskEpisodePairings(messages, admitted, buildRawBackgroundTaskIndex(messages))
    for (const { message, part } of candidates) {
        outcomes.set(message.info.id, classifyAsyncTaskReturnPart(message, part, pairings))
    }
    return outcomes
}

/** Convenience predicate for consumers that only need the boolean (accounting, list building). */
export const isClassifiedAsyncCallback = (
    outcome: AsyncTaskReturnClassificationResult | undefined,
): outcome is Extract<AsyncTaskReturnClassificationResult, { kind: "classified" }> =>
    outcome?.kind === "classified"

/* ============================================================================================ *
 * THE SIBLING ASYNC-REGION DOMAIN — target, key, evidence, journal (CP-040 §3.3/§3.4/§3.5.1)
 *
 * WHAT MAKES THIS A SIBLING RATHER THAN AN EXTENSION. CP-038's active-representation domain
 * indexes occurrences by CallID: `buildRawMessageIndex` puts only `part.type === "tool"` into
 * `toolsByCallId` (`active-representation.ts:70-96`). A callback region lives inside a synthetic
 * user-message TEXT part and has no CallID, so it is OUTSIDE that index BY CONSTRUCTION — not
 * rejected by it. `active-representation.ts:477-481` states the licence in those words and names
 * this class: a sibling matrix may be added under the same single authority (RA-1/RA-3).
 *
 * WHAT THAT FORBIDS, and it is the constraint most likely to be eroded by a later convenience:
 * the region is NEVER addressed by `sourceTaskCallId`. That CallID belongs to the source Task
 * STUB — a different occurrence, in a different message, with its own CallID-keyed address. Using
 * it here would alias two occurrences onto one grant and one body slot, so folding the stub would
 * silently make a live callback bodyless. `sourceTaskCallId` is confined to the witness below,
 * where it proves WHICH EPISODE this callback correlates with and nothing else (§3.5.1).
 * ============================================================================================ */

/**
 * The durable structural address of one operative region.
 *
 * Every field is a HOST-MINTED RAW identifier. Deliberately no `msgNNNN`: a message ref is a
 * session-local rendered LABEL, rebuilt from the current raw message set on resume
 * (`persistence.ts` omits `messageRefs`) and rebuilt wholesale by a fork, so a durable record
 * keyed on one would silently point at a different target after either event (§3.3). The
 * compound ref may be SPLIT — its left half resolved through `messageRefs.byRef`, its right half
 * used as-is — but never stored whole, because the halves have different lifetimes: the tag is a
 * property of the host's own envelope grammar and survives both events unchanged.
 */
export type AsyncRegionTarget = {
    readonly kind: "async-task-return-region"
    /** Durable raw `msg_…` of the CALLBACK message — never the source Task's message. */
    readonly parentMessageId: string
    /** Durable raw `prt_…`; the first callback part, per `admitStructuralCandidate`. */
    readonly partId: string
    /** Which tag's interior — the compound ref's fragment. */
    readonly region: AsyncCallbackRegionTag
}

/** Class-local durable equality key. Not CP-038 machinery, and not a cross-class target union. */
export type AsyncRegionKey = string & { readonly __brand: "AsyncRegionKey" }

/**
 * WHY `region` IS IN THE KEY WHEN TWO FIELDS WOULD ALREADY BE UNIQUE. `parentMessageId + partId`
 * identifies the target today, because a classified callback exposes exactly ONE region: the
 * two-region shape (an `error`/`cancelled` envelope carrying `task_prior_output`) is DECLINED and
 * never classified. §3.3 states this precisely, because an earlier revision overstated the
 * omission as a live silent-corruption defect. The field is carried anyway — §0.5 permits a
 * future class to expose several regions, and paying one constant field now avoids a persisted-
 * format migration then. Current uniqueness and forward-compatible identity are different
 * questions; the former does not make the field optional.
 *
 * THE ENCODING IS INJECTIVE, AND FOR A DIFFERENT REASON THAN `regionGrantKey`'s. That helper had
 * to be repaired to a length-prefixed join because a bare `:` join is non-injective over
 * identifiers that may themselves contain `:` — and they may: OpenCode validates a
 * caller-supplied ID by PREFIX ALONE (`packages/core/src/id/id.ts:24-33`), so no charset
 * invariant exists to lean on. `stableCanonicalJson` needs no such repair and no such invariant:
 * it encodes each element with `JSON.stringify`, which QUOTES AND ESCAPES the element, so
 * `["a", "b:c"]` and `["a:b", "c"]` cannot collapse onto one string whatever the fields contain.
 * The two keys are therefore injective by different mechanisms — do not "harmonize" this one onto
 * the length-prefixed form, and do not weaken it to a bare join on the reasoning the other one
 * disproved. Pinned by test, because nothing reads the key back: an ambiguity here would surface
 * only as one region's revisions silently applying to another.
 *
 * NOT CO-HOMED WITH `regionGrantKey` at `messages/utils.ts`, and that is deliberate rather than an
 * oversight of the co-homing rule. That rule exists because the PROMOTION GRANT is one shared
 * `Set<string>` in which independently-authored prefixes could collide undetectably. This key
 * indexes a class-local `Record` that no other class writes to, so it shares no datum with
 * `msg:`/`block:`/`region:` and cannot collide with them.
 */
export const asyncRegionKey = (target: AsyncRegionTarget): AsyncRegionKey =>
    stableCanonicalJson([
        target.kind,
        target.parentMessageId,
        target.partId,
        target.region,
    ]) as AsyncRegionKey

/** Narrowing guard over the exposed set, so no caller has to widen `region` by assertion. */
export const isAsyncCallbackRegionTag = (value: string): value is AsyncCallbackRegionTag =>
    (ASYNC_CALLBACK_REGION_TAGS as readonly string[]).includes(value)

/**
 * CP-040 §3.5.2 — mint a durable target from the three fields a staged operation carries.
 *
 * HOMED HERE because target identity is class-local (AM-6), and because the `region` narrowing is
 * the whole point: a `StagedRegionTarget` types `region` as plain `string`, so every consumer that
 * needs an `AsyncRegionTarget` would otherwise reach for `as AsyncCallbackRegionTag`. One assertion
 * in one file is a small lie; the same assertion at three call sites is how an unexposed tag
 * eventually gets a durable journal key. `null` is the honest answer, and its callers fail closed.
 *
 * It does NOT prove the target exists, is host-recorded, or is still classified — that is
 * `resolveAsyncRegion`'s job against fresh raw. This is identity construction only.
 */
export const asyncRegionTargetFor = (fields: {
    readonly parentMessageId: string
    readonly partId: string
    readonly region: string
}): AsyncRegionTarget | null =>
    isAsyncCallbackRegionTag(fields.region)
        ? {
              kind: "async-task-return-region",
              parentMessageId: fields.parentMessageId,
              partId: fields.partId,
              region: fields.region,
          }
        : null

/**
 * Durable target identity plus the integrity evidence a stored revision is checked against.
 *
 * The witness is re-derived from fresh raw bytes on apply, resume, and fork and COMPARED with the
 * stored record; a mismatch quarantines that region rather than selecting a different target or
 * trusting the stored copy (§3.5.1). `canonicalTextSha256` lives inside the witness for the same
 * reason — it is target/integrity evidence, NOT a commit boundary. Conflating the two would make
 * target identity and authoring save-point one field, which is what §3.5.2 forbids when it says
 * no case may be added to `CommitBoundary`.
 */
export type AsyncRegionTargetEvidence = {
    readonly target: AsyncRegionTarget
    readonly witness: CooperativePluginWitness
    /**
     * The source Task's own description, carried for diagnostics only. NEVER a callback
     * correlation conjunct: a callback carries no description at all, so requiring one is
     * unsatisfiable by absence and a literal implementation classifies nothing — the defect
     * recorded at `deriveAsyncTaskEpisodePairings`.
     */
    readonly sourceDescription: string
}

/**
 * The evidence decoder's cross-check, stated as code because the two field sets serve different
 * schemas — target IDENTITY versus correlation PROOF — and may never diverge. Disagreement
 * rejects the whole current-version graph rather than preferring either copy (§3.5.1).
 */
export const evidenceTargetAgrees = (evidence: AsyncRegionTargetEvidence): boolean =>
    evidence.target.parentMessageId === evidence.witness.parentMessageId &&
    evidence.target.partId === evidence.witness.partId

/**
 * One authored region mutation.
 *
 * `commit` is the batch's EXISTING boundary — `tool-call` for explicit `execute-management`,
 * `request-tail` for overflow auto-application. There is no `AsyncRegionBoundary` and none may be
 * added: `CommitBoundary` adjudicates the authoring SAVE-POINT, not the managed target's identity
 * (§3.5.2).
 *
 * `authoredKey` describes the AUTHORING act, not the target — its `callId` is the prune /
 * extract-distill tool call's own CallID, exactly as `resolveAuthoredKey(messages, ctx.messageID,
 * "prune", invokingCallId)` supplies for tool-output revisions. A region having no CallID of its
 * own is therefore no obstacle here. It is REQUIRED rather than optional (unlike `ToolRevision`'s)
 * because this class has no migrated legacy baseline: every region revision that can exist is
 * authored post-v6.
 */
export type AsyncRegionRevision = {
    readonly representation: { kind: "extract-distill"; text: string } | { kind: "prune" }
    readonly commit: CommitBoundary
    readonly authoredKey: AuthoredMutationKey
    readonly source: "prune" | "extract-distill" | "compress-induced"
}

/**
 * Append-only ordered revisions per region — the sibling of `ToolRevisionJournal`, and separate
 * from it. Keeping the stores apart is what keeps CP-038's tool-output types unchanged in
 * meaning; a shared journal would have to widen its key domain to admit a CallID-less member.
 */
export type AsyncRegionJournal = Record<AsyncRegionKey, AsyncRegionRevision[]>

export type AsyncRegionTargetEvidenceStore = Record<AsyncRegionKey, AsyncRegionTargetEvidence>

/**
 * The value beside the durable key, computed once at the grant and never re-derived.
 *
 * `regionKey` and `messageRef` are LIVE: `eligibleBodyPopulation` walks this map to count the
 * body targets the starvation footer reports, resolving membership through
 * `regionListMembership` (which reads `messageRef`) and the staged check (which reads
 * `regionKey`).
 *
 * `description` and `tokens` are MINTED BUT CURRENTLY UNREAD. They were render slots for the
 * capacity delta's line, which CP-ctx-047 step 6 retired with the manageable-outputs list;
 * they are retained for enumeration's region rows rather than removed, because step 6 changes
 * no persisted or structural shape. Do not read them as live. `description` is the correlated
 * source Task's `description` parameter, read through `extractParameterKey`, and is the empty
 * string when that Task part has aged out of the tool cache.
 */
export type AsyncRegionListEntry = {
    readonly regionKey: AsyncRegionKey
    /** `msgNNNN` of the CALLBACK message — the compress boundary and position-hint base. */
    readonly messageRef: string
    readonly description: string
    /**
     * The REGION's own token count, not the part's: the envelope survives every body op.
     *
     * CP-ctx-058 A4 — OPTIONAL, because a count can be withheld. When the session's informational
     * basis is unavailable, or the count itself fails, there is no amount to report — and the
     * entry must still exist, because its `regionKey` is this region's only membership record
     * (`eligibleBodyPopulation` walks exactly that). A4 withholds the AMOUNT, never the known
     * identity, and an optional field is how that distinction is expressed rather than asserted.
     * `0` would be a fabricated quantity indistinguishable from an empty region.
     */
    readonly tokens?: number
}

/**
 * PROCESS-LOCAL, and never persisted — the sibling of `manageableIdMap`, which is likewise
 * rebuilt each phase rather than restored. It maps the rendered compound ref an agent types to
 * the durable key, so exactly one direction of the label/key split is cached and the label never
 * enters durable state (§3.3).
 *
 * IT IS ALSO THE ENUMERATION, which is why the value grew past the bare key. A region has no
 * callID and is absent from `manageableIdMap` (§11 B2), so without a sibling enumeration a
 * promoted region would have no membership record at all. Appending here at the grant is what
 * closes that gap, and appending is all it does: the map is never rebuilt mid-phase, so an
 * in-flight ref stays valid for the whole phase exactly as a callID ref does — with ONE exception,
 * CP-ctx-065 P19: when a numbered message is deleted (`/undo`), `rebuildNumberingIfDeleted`
 * (`message-ids.ts`) renumbers from stored history and REKEYS each entry here to its message's
 * current number (same region, new message part), dropping entries whose message is gone.
 */
export type AsyncRegionListMap = Map<string, AsyncRegionListEntry>

/* ============================================================================================ *
 * RESOLVER — a compound ref to a structural target (CP-040 §3.3 / §3.4 / §3.5.1)
 * ============================================================================================ */

export type AsyncRegionRequest = {
    readonly compoundRef: string
    readonly region: AsyncCallbackRegionTag
    readonly parentMessageId?: string
    readonly partId?: string
}

/**
 * NEITHER IS PRODUCED BY `resolveAsyncRegion`, and that much is unchanged — but they are no
 * longer reserved for the same reason, so the two are stated apart.
 *
 * `integrity-mismatch` HAS A PRODUCER, outside this resolver. The durable state its comparison
 * needs exists: the region graph persists, and `corroborateRegionRecord` compares a stored
 * witness against the current classification. CP-ctx-057 C3 wired that comparison into the
 * body-ref path, which refuses a contradicted stored record with this reason before any body is
 * extracted or staged. `resolveAsyncRegion` still does not manufacture the absence itself — the
 * verdict rides `materializeRegionRef`'s result and is disclosed by the body tools after S-body
 * authority — so a test asserting THIS function emits it would still assert against code that
 * does not exist.
 *
 * `fork-filtered` REMAINS RESERVED, and for a reason that is structural rather than pending:
 * `forkedRegionState` drops unmapped, unclassified and source-not-copied entries BEFORE child
 * refs are derived, so a filtered region has no ref left to resolve. Do not wire a synthetic
 * producer for it.
 *
 * `not-host-recorded` is NOT in CP-040 §3.5.1's union and is added here — see
 * `PersistenceMembershipEvidence` for why the omission is a defect rather than a choice.
 */
export type AsyncRegionAbsenceReason =
    | "missing-target"
    | "missing-parent"
    | "missing-part"
    | "not-host-recorded"
    | "uncorrelated"
    | "ambiguous"
    | "malformed"
    | "integrity-mismatch"
    | "fork-filtered"

/**
 * §3.1.2 rule 2's addressability gate, as an input the resolver cannot skip.
 *
 * THE RULE: actionable addressability requires POSITIVE evidence that the host recorded this
 * MessageID, and for a body region its PartID too. An ID-shaped field is not that evidence —
 * ICM's own never-persisted U1/U2 carry well-formed IDs. A request-only message (one an earlier
 * plugin in the shared-output chain appended, exactly as ICM appends its own) is **visible,
 * tagged, and counted, but not addressable**: granting it an address would let a durable record
 * name a message that cannot be found again on the next request.
 *
 * WHY THIS IS A PARAMETER AND NOT AN IMPLEMENTATION. §3.1.2 rule 2 ends: *"This document states
 * the requirement; it does not design the storage API that satisfies it."* No such API exists in
 * `lib/` today — a targeted sweep found the gate referenced only in prose. B1 therefore
 * implements the CONSULT and leaves the SOURCE to the lane that has one, rather than inventing a
 * storage contract the CP declines to specify.
 *
 * THE HAZARD THAT CREATES, named because a later lane will meet it: a predicate parameter can be
 * satisfied vacuously with `() => true`, which produces a gate that passes while gating nothing —
 * the same false-guarantee failure `tests/presentation-boundary.test.ts` refuses in its header.
 * Whoever wires this at B2/B4 owes a real evidence source, and the wave-end audit should treat a
 * constant-true implementation as a finding rather than as wiring.
 *
 * The rule also says the check is obtained "once per candidate at classification and cached for
 * the session". Obtaining and caching is therefore classification-time work, not resolution-time:
 * this consults a decision already made.
 */
export type PersistenceMembershipEvidence = {
    /** Positive evidence the host recorded this message and this part within it. */
    readonly hostRecorded: (messageId: string, partId: string) => boolean
}

export type AsyncRegionResolution =
    | {
          kind: "present"
          target: AsyncRegionTarget
          key: AsyncRegionKey
          evidence: AsyncRegionTargetEvidence
          state: AsyncCallbackState
          description: string
          prefix: string
          body: string
          suffix: string
          rawParent: DeepReadonly<WithParts>
          rawPart: DeepReadonly<TextPart>
      }
    | {
          kind: "absent"
          request: AsyncRegionRequest
          reason: AsyncRegionAbsenceReason
          /**
           * The underlying classifier reason, when one exists. Carried so a caller can
           * distinguish outcomes that share a `reason` — most importantly the DECLINE
           * (`DECLINED_PRIOR_OUTPUT`), which §10.3 requires be distinguishable from an ordinary
           * negative and which `manage-rejects.ts` already keys on. Carrying it here is what
           * keeps the reason union at the size §3.5.1 specifies instead of growing one arm per
           * classifier outcome.
           */
          detail?: string
          /**
           * The tag this envelope ACTUALLY exposes, when the ref named a different one.
           *
           * A separate field rather than more `detail`, because it is a different KIND of thing:
           * `detail` explains why the answer is no, this supplies the address that would have
           * been yes. §3.2's rejection pair requires the wrong-tag cause to read *"The one region
           * it exposes is msg0042-task_result"* — naming the correct ref, not merely denying the
           * wrong one — and a rejection that withholds an address it is holding teaches less
           * than it could at exactly the moment the agent needs it.
           */
          exposedRegion?: AsyncCallbackRegionTag
      }

export type AsyncRegionResolutionInput = {
    readonly request: AsyncRegionRequest
    /**
     * The raw MessageID the request's message component resolved to through
     * `state.messageRefs.byRef`, or `undefined` when it did not resolve. Resolution of the LABEL
     * is the caller's — this module never sees `messageRefs`, because a durable target may never
     * be keyed on a session-local rendered label (§3.3).
     */
    readonly rawMessageId: string | undefined
    readonly raw: RawMessageIndex
    readonly classifications: AsyncCallbackClassificationMap
    readonly membership: PersistenceMembershipEvidence
    /** Diagnostic provenance only, from the correlated source Task. Never a correlation conjunct. */
    readonly sourceDescription?: string
}

const absent = (
    request: AsyncRegionRequest,
    reason: AsyncRegionAbsenceReason,
    detail?: string,
    exposedRegion?: AsyncCallbackRegionTag,
): AsyncRegionResolution => {
    const base = { kind: "absent" as const, request, reason }
    if (detail === undefined && exposedRegion === undefined) return base
    if (exposedRegion === undefined) return { ...base, detail }
    if (detail === undefined) return { ...base, exposedRegion }
    return { ...base, detail, exposedRegion }
}

/**
 * SHAPE DISPATCH NEVER ESTABLISHES MEMBERSHIP, and this function is where that separation is
 * enforced. After the synchronous lookup genuinely misses (`bodyToolLane`), a ref is routed here
 * because the fragment has the SHAPE of a region tag — `msg0042-foo_bar` satisfies that too.
 * Whether the named message actually exposes the named region is decided below, from the
 * classification, and produces its own distinct absent outcome (§3.4).
 *
 * A ref naming the WRONG region for the resolved state — `task_error` on a `completed` callback —
 * is an ordinary unresolved ref, not a special case: §3.3 says so directly, and it follows from
 * state → tag not being a bijection (`error` and `cancelled` share `task_error`), which is why
 * the resolved STATE rather than the tag is what a ref is checked against.
 */
export const resolveAsyncRegion = (input: AsyncRegionResolutionInput): AsyncRegionResolution => {
    const { request, rawMessageId, raw, classifications, membership } = input

    if (rawMessageId === undefined) return absent(request, "missing-target")

    const rawParent = raw.messagesById.get(rawMessageId)
    if (!rawParent) return absent(request, "missing-parent")

    const outcome = classifications.get(rawMessageId)
    if (!outcome) return absent(request, "uncorrelated", "no-candidate")
    if (outcome.kind === "retryable") {
        // The fast-callback race: NOT a permanent negative, and no authority is granted. A later
        // fresh snapshot may classify. Reported as uncorrelated with its own detail so a caller
        // can say "not yet" rather than "never".
        return absent(request, "uncorrelated", outcome.reason)
    }
    if (outcome.kind === "not-classified") {
        // `unpaired-ambiguous` is the only outcome that means "two eligible owners"; everything
        // else — structural rejects, the decline, an unpaired-none — is either malformed for
        // addressing purposes or uncorrelated. The classifier reason rides `detail`, which is
        // what keeps the DECLINE distinguishable without a tenth reason arm.
        if (outcome.reason === "unpaired-ambiguous" || outcome.reason === "second-callback-part") {
            return absent(request, "ambiguous", outcome.reason)
        }
        if (outcome.reason === "unpaired-none" || outcome.reason === "no-derived-pairing") {
            return absent(request, "uncorrelated", outcome.reason)
        }
        return absent(request, "malformed", outcome.reason)
    }

    const { value: classification, witness } = outcome

    // REGION MEMBERSHIP, proved separately from dispatch. The exposed set is what classification
    // reports, never what the ref claims and never a scan of the body for the tag — a scan is the
    // exact vector the correlated single-match construction closes.
    // The tag this envelope exposes rides along, so the rejection can name the ref that WOULD
    // have worked (§3.2). Carried here rather than re-derived by the caller because the
    // classification is in hand at exactly this point and nowhere later.
    if (classification.regionTag !== request.region) {
        return absent(request, "missing-target", "region-not-exposed", classification.regionTag)
    }

    const parts = Array.isArray(rawParent.parts) ? rawParent.parts : []
    const rawPart = parts[0] as DeepReadonly<TextPart> | undefined
    if (!rawPart || rawPart.id !== witness.partId || rawPart.type !== "text") {
        return absent(request, "missing-part")
    }

    // §3.1.2 rule 2. Runs AFTER classification and BEFORE a target is handed back, so naming a
    // region cannot reach past it: every region of an unaddressable message is equally
    // unaddressable, which falls out of the gate running on the message and part rather than on
    // the region (§3.3).
    if (!membership.hostRecorded(rawMessageId, witness.partId)) {
        return absent(request, "not-host-recorded")
    }

    return presentResolvedRegion(
        rawMessageId,
        witness,
        classification,
        rawParent,
        rawPart,
        input.sourceDescription ?? "",
    )
}

/**
 * THE ONE SITE THAT SLICES A REGION OUT OF A CALLBACK PART — shared by both entry points, and
 * shared deliberately.
 *
 * There are two directions into this domain. `resolveAsyncRegion` above serves an AGENT-SUPPLIED
 * REF and is gated on §3.1.2 rule 2 membership. `canonicalRegionWriteFor` below serves a DURABLE
 * RECORD ICM already owns and is gated on corroboration instead. They ask different admission
 * questions, but once admitted they must produce byte-identical prefix/body/suffix or the writer
 * could render a region the body tool valued differently.
 *
 * Extracting it is also what keeps §12.2's "a second async-region resolver/materializer appears
 * outside the sibling home" from arriving by the back door: the alternative was for the writer to
 * slice `rawText.slice(bodyStart, bodyEnd)` itself, which is a second derivation site wearing a
 * different name.
 *
 * Offsets are FIXED BY THE TEMPLATE, carried through from the validated parse. Slicing rather
 * than searching is what keeps body content — a nested lookalike envelope, a fabricated
 * `task_evidence=` line, a `</task_result>` inside the body — from steering a boundary (§4.3).
 */
function presentResolvedRegion(
    rawMessageId: string,
    witness: CooperativePluginWitness,
    classification: AsyncTaskReturnClassification,
    rawParent: DeepReadonly<WithParts>,
    rawPart: DeepReadonly<TextPart>,
    sourceDescription: string,
    // NARROWED to the present arm rather than the union: this helper is reached only after
    // admission has already succeeded, so it can never be absent. Saying so in the signature is
    // what lets `canonicalRegionWriteFor` read `.target` without a cast that would also silence a
    // genuine mistake.
): Extract<AsyncRegionResolution, { kind: "present" }> {
    const target: AsyncRegionTarget = {
        kind: "async-task-return-region",
        parentMessageId: rawMessageId,
        partId: witness.partId,
        region: classification.regionTag,
    }

    const rawText = typeof rawPart.text === "string" ? rawPart.text : ""
    return {
        kind: "present",
        target,
        key: asyncRegionKey(target),
        evidence: { target, witness, sourceDescription },
        state: classification.state,
        description: sourceDescription,
        prefix: rawText.slice(0, classification.bodyStart),
        body: rawText.slice(classification.bodyStart, classification.bodyEnd),
        suffix: rawText.slice(classification.bodyEnd),
        rawParent,
        rawPart,
    }
}

/**
 * The durable-record integrity comparison (§3.5.1), separated from resolution because it needs a
 * STORED record and resolution does not. Lane B4 calls it on apply, resume, and fork: re-derive
 * the witness from fresh raw bytes, hash the newly admitted raw text, and compare BOTH against
 * the stored evidence. A mismatch quarantines that region — it never selects a different target
 * and never silently trusts the stored copy.
 */
export const regionEvidenceMatches = (
    stored: AsyncRegionTargetEvidence,
    fresh: CooperativePluginWitness,
): boolean =>
    stored.witness.parentMessageId === fresh.parentMessageId &&
    stored.witness.partId === fresh.partId &&
    stored.witness.childSessionId === fresh.childSessionId &&
    stored.witness.sourceTaskCallId === fresh.sourceTaskCallId &&
    stored.witness.canonicalTextSha256 === fresh.canonicalTextSha256

/**
 * CP-040 §5.4 (lane B4) — resume reconciliation: re-derive every restored target's witness from
 * fresh raw, and refuse to replay anything that no longer corroborates.
 *
 * WHY THIS EXISTS AT ALL, stated precisely because the gap is invisible from either side.
 * `materializeActiveAsyncRegion` selects a stored revision on `commitSurvives` ALONE — whether
 * the authoring save-point still exists — which is a question about the AUTHORING act, not about
 * the target. Nothing in that path asks whether the raw callback bytes a revision was authored
 * against are still the bytes present now. Without this pass a restored journal entry replays
 * over whatever text now occupies that message and part, which is how a managed body silently
 * migrates onto a different callback.
 *
 * THE TWO NEGATIVE OUTCOMES ARE DIFFERENT FACTS AND ARE REPORTED SEPARATELY (§11's "calibrated
 * corruption/legitimate-drop diagnostics"). Collapsing them would make the ordinary case and the
 * alarming case indistinguishable in a log, and the ordinary case is common:
 *
 *   - `dropped` — the raw source is GONE or no longer classifies. Expected after native
 *     compaction, deletion, or an episode that never finalized. §5.2 row 5: the target becomes
 *     inactive; it is never rebound to whatever message now carries the old label.
 *   - `quarantined` — the raw source is PRESENT and still classifies, but the freshly derived
 *     witness disagrees with the stored evidence. That means the bytes, the correlated episode,
 *     or the child session changed under a durable record. §5.4: quarantine the target rather
 *     than preferring the stored value.
 *
 * BOTH DROP THE JOURNAL ENTRY TOO, and that is not tidiness — it is the whole safety property.
 * Retiring the evidence while leaving the revisions would leave exactly the state this pass
 * exists to prevent: a stored body that still replays with nothing left to check it against.
 *
 * THE CONSERVATIVE DIRECTION IS DELIBERATE. A retired region renders RAW, so the failure mode is
 * showing the agent more than it last chose to keep — never presenting a stale managed body as
 * though it were current. A persisted witness is never trusted as a claim (§5.4).
 */
export type RestoredRegionReconciliation = {
    readonly evidence: AsyncRegionTargetEvidenceStore
    readonly revisions: AsyncRegionJournal
    readonly dropped: readonly AsyncRegionKey[]
    readonly quarantined: readonly AsyncRegionKey[]
}

/**
 * THE ONE ANSWER TO "IS THIS DURABLE RECORD STILL ABOUT THIS CALLBACK?" — extracted at lane B5
 * because a SECOND consumer arrived and the question must not be answered twice.
 *
 * It was inlined in `reconcileRestoredRegionEvidence` below, where it ran once per session on
 * resume. Lane B5's canonical writer needs the identical question on every transform, and B4's
 * own finding is why it may not re-derive its own version: `materializeActiveAsyncRegion` selects
 * a stored revision on `commitSurvives` ALONE — a question about the AUTHORING act — so nothing
 * in the materialization path asks whether the raw bytes a revision was authored against are
 * still the bytes present now. A writer that skipped this would replay a stored body over
 * whatever text now occupies that message and part.
 *
 * THREE-VALUED, because the two negatives are different facts and both callers need them apart:
 * `dropped` is the ordinary disappearance (compaction, deletion, an episode that never
 * finalized), `quarantined` means the record is contradicted by bytes that ARE present. See
 * `reconcileRestoredRegionEvidence`'s docblock for the full statement of that asymmetry.
 *
 * The hash is inside `regionEvidenceMatches`, so a body that has already been rewritten in this
 * same array fails corroboration rather than being rewritten a second time. That is what makes
 * the writer idempotent by construction instead of by a visited-set.
 */
export type RegionRecordCorroboration =
    | {
          kind: "corroborated"
          witness: CooperativePluginWitness
          /** Carried so a caller cannot re-narrow the outcome and pick a DIFFERENT classification. */
          classification: AsyncTaskReturnClassification
      }
    | { kind: "dropped" }
    | { kind: "quarantined" }

export const corroborateRegionRecord = (
    record: AsyncRegionTargetEvidence | undefined,
    outcome: AsyncTaskReturnClassificationResult | undefined,
): RegionRecordCorroboration => {
    if (!record?.target) return { kind: "dropped" }

    // Not classified NOW covers every legitimate disappearance in one predicate: the message is
    // gone, its part is gone, it never was a callback, or its episode is unfinalized.
    if (!isClassifiedAsyncCallback(outcome)) return { kind: "dropped" }

    // Present but different. Each of these is a genuine disagreement about WHICH occurrence this
    // durable record addresses, so none may fall through to the stored value.
    if (
        outcome.witness.partId !== record.target.partId ||
        outcome.value.regionTag !== record.target.region ||
        !regionEvidenceMatches(record, outcome.witness)
    ) {
        return { kind: "quarantined" }
    }

    return { kind: "corroborated", witness: outcome.witness, classification: outcome.value }
}

export const reconcileRestoredRegionEvidence = (
    storedEvidence: AsyncRegionTargetEvidenceStore,
    storedRevisions: AsyncRegionJournal,
    classifications: AsyncCallbackClassificationMap,
): RestoredRegionReconciliation => {
    const evidence: AsyncRegionTargetEvidenceStore = {}
    const revisions: AsyncRegionJournal = {}
    const dropped: AsyncRegionKey[] = []
    const quarantined: AsyncRegionKey[] = []

    for (const rawKey of Object.keys(storedEvidence ?? {})) {
        const key = rawKey as AsyncRegionKey
        const record = storedEvidence[key]
        // The predicate is single-homed at `corroborateRegionRecord` above, because lane B5's
        // canonical writer asks the identical question on every transform. Two copies of a
        // target-identity test is how one of them drifts.
        const verdict = corroborateRegionRecord(
            record,
            record?.target ? classifications.get(record.target.parentMessageId) : undefined,
        )
        if (verdict.kind === "dropped") {
            dropped.push(key)
            continue
        }
        if (verdict.kind === "quarantined") {
            quarantined.push(key)
            continue
        }

        evidence[key] = record
        const carried = storedRevisions?.[key]
        if (Array.isArray(carried) && carried.length > 0) revisions[key] = carried
    }

    return { evidence, revisions, dropped, quarantined }
}

/* ============================================================================================ *
 * MATERIALIZER — the complete canonical callback part (CP-040 §3.5.1)
 * ============================================================================================ */

/**
 * Region-keyed, and that is the whole point: `WithholdingView` is CallID-keyed
 * (`types.ts:1140-1143`) and a region has no CallID, so the sibling carries its own set rather
 * than widening CP-038's.
 *
 * ONE SET, AND THE SECOND WAS RETIRED RATHER THAN LEFT RESERVED (lane B7b). B1 declared a
 * companion `storageOnlyRegionKeys` to feed the materializer's `storage-only` arm, and B7a left
 * it producerless on the ground that DR-7 fixes every region candidate at the `storage-only`
 * TIER, so the tier cannot discriminate two sets. B7b closes it the other way, because no
 * coherent producer exists AND the shape was a live mis-wiring hazard:
 *
 *   - the only non-arbitrary population rule available is "every region", since every classified
 *     callback is a `task` return and therefore R3 — and populating it that way would make every
 *     region permanently `bodyless`, silently removing the whole capability;
 *   - a key that IS withheld already belongs in `withheldRegionKeys`, and the materializer checks
 *     that arm first, so a second membership could only ever be dead;
 *   - CP-040 §3.5.5's own operation matrix collapses "overflow-withheld / storage-only bodyless"
 *     into ONE row, so the CP does not ask for two producers.
 *
 * `storage-only` SURVIVES IN `AsyncRegionBodylessReason`, which is CP-040 §3.5.1's declared union
 * and not this view's to narrow. It is reserved there in exactly the sense
 * `AsyncRegionAbsenceReason`'s `fork-filtered` is — a stable union member with no producer. The
 * comparison names `fork-filtered` ALONE now: `integrity-mismatch` acquired a producer with
 * CP-ctx-057 C3, where the body-ref path refuses a contradicted stored record, so it is no
 * longer an example of producerless vocabulary. That is the cheap, safe form of reserved
 * vocabulary: a union member cannot be mis-wired, whereas a reserved SET is a parameter every
 * caller must construct and any caller could populate.
 */
export type AsyncRegionWithholdingView = {
    readonly withheldRegionKeys: ReadonlySet<AsyncRegionKey>
}

/**
 * Lane B7 — the view the materializer consumes, projected from ICM's withholding state.
 *
 * IT REPLACES A PLACEHOLDER, and the replacement is the point: while `apply-management` passed a
 * hard-coded empty view, a withheld region could never report `bodyless` at all, so every body
 * tool would have gone on serving the raw interior of content ICM had already withheld from the
 * request. Nothing populated the state then; the wiring still had to exist before anything could.
 */
export const asyncRegionWithholdingView = (
    withheldRegionKeys: ReadonlySet<string>,
): AsyncRegionWithholdingView => ({
    withheldRegionKeys: withheldRegionKeys as ReadonlySet<AsyncRegionKey>,
})

/**
 * CP-040 §3.5.1's declared union, carried whole. `storage-only` is RESERVED and has no producer —
 * it names the same condition `overflow-withheld` does for this class, and §3.5.5's matrix gives
 * the two one row. See `AsyncRegionWithholdingView`.
 */
export type AsyncRegionBodylessReason =
    | "overflow-withheld"
    | "storage-only"
    | "callback-parent-omitted"
    | "native-compacted"

export type ActiveAsyncRegion =
    | { kind: "raw"; target: AsyncRegionTarget; canonicalPartText: string; body: string }
    | { kind: "journal-body"; target: AsyncRegionTarget; canonicalPartText: string; body: string }
    | { kind: "journal-prune"; target: AsyncRegionTarget; canonicalPartText: string }
    | { kind: "bodyless"; target?: AsyncRegionTarget; reason: AsyncRegionBodylessReason }
    | { kind: "absent"; request: AsyncRegionRequest; reason: AsyncRegionAbsenceReason; detail?: string }

/**
 * COMPRESSED-PARENT IS CALLBACK-LOCAL, AND THE SIGNATURE IS WHAT PINS IT.
 *
 * A region is bodyless for compression when the CALLBACK's own message is omitted — never when
 * the source Task stub's message is. The wrong implementation is available and plausible: ask
 * `compressionView.compressedParentCallIds.has(sourceTaskCallId)`. That index is populated only
 * for located TOOL occurrences whose own parent MessageID is omitted
 * (`compress-journal.ts:1016-1024`), so consulting it with the source Task's CallID would make a
 * still-present callback report bodyless the moment the agent folded the stub — a live body
 * silently unreachable, with no error anywhere.
 *
 * So this input takes `Pick<DerivedCompressionView, "omittedMessageIds">` rather than the whole
 * view. The wrong index is not merely discouraged, it is ABSENT FROM THE PARAMETER — a comment
 * can be read past, a narrowed type cannot. §3.5.1's two-direction falsifier is pinned by test on
 * top of it.
 *
 * Native compaction is message-level for the same reason: `compactedCallIds` is itself derived
 * from `isNativelyCompacted(state, parent)` per CallID (`target-classification.ts`), so the
 * callback's equivalent is that predicate on the callback message, expressed as a MessageID set.
 *
 * Precedence mirrors AM-5 exactly on the arms both classes share:
 *   absent → compressed-parent → overflow-withheld → native-compacted
 *          → latest surviving revision → raw.
 * There is no nonterminal arm (`admitStructuralCandidate` rejects `running`, so a classified
 * callback is terminal by construction), no legacy arm (this class has no v3 baseline), and no
 * `storage-only` arm — see `AsyncRegionWithholdingView` for why that reason has no producer and
 * why retiring its SET while keeping the union member is the safe form of reserved vocabulary.
 */
export type AsyncRegionMaterializationInput = {
    readonly resolution: AsyncRegionResolution
    readonly journal: readonly AsyncRegionRevision[] | undefined
    readonly raw: RawMessageIndex
    readonly compressionView: Pick<DerivedCompressionView, "omittedMessageIds">
    readonly withholding: AsyncRegionWithholdingView
    readonly nativeCompactedMessageIds: ReadonlySet<string>
    readonly fingerprintOrderedPartIds: (partIds: readonly string[]) => string
    /**
     * The AUTHORITATIVE commit-survival closure, supplied when `raw` is only a SUBSET of the
     * transcript survival is a fact about. See `selectSurvivingRegionRevision` for the domain
     * split; omit it whenever `raw` IS the authoritative transcript, which every caller but the
     * speculative valuation pass satisfies.
     */
    readonly commitSurvives?: (commit: CommitBoundary) => boolean
}

/**
 * The latest region revision whose batch boundary survives post-cleanup raw; else `null`.
 *
 * `survives` separates the two domains a SUBSET render conflates, exactly as B1's
 * `deriveCurrentCompressionSnapshot(…, survivalSource)` does for synchronous outputs and as
 * `materializeCandidateActiveTable`'s own survival parameter does for the active table. Commit
 * survival asks whether the message that EXECUTED an operation is still in the authoritative
 * transcript; `raw` is only the population being rendered and counted. Keying survival on a
 * removal subset declares every operation whose executor sits outside that subset dead and
 * resurrects the raw body it had already replaced (Gate C re-audit R1).
 *
 * Defaulting to `raw` keeps every authoritative caller — whose population IS its survival domain
 * — byte-identical; only a subset caller must supply the wider domain, and the one production
 * subset caller (`applyManagement`'s speculative pass) receives it from a snapshot whose own
 * `speculativeSurvivalSource` is REQUIRED, so the authoritative value is structurally guaranteed
 * rather than remembered.
 */
export const selectSurvivingRegionRevision = (
    revisions: readonly AsyncRegionRevision[] | undefined,
    raw: RawMessageIndex,
    fingerprintOrderedPartIds: (partIds: readonly string[]) => string,
    survives?: (commit: CommitBoundary) => boolean,
): AsyncRegionRevision | null => {
    if (!revisions?.length) return null
    for (let i = revisions.length - 1; i >= 0; i--) {
        const commit = revisions[i].commit
        const alive = survives
            ? survives(commit)
            : commitSurvives(commit, raw, fingerprintOrderedPartIds)
        if (alive) return revisions[i]
    }
    return null
}

export const materializeActiveAsyncRegion = (input: AsyncRegionMaterializationInput): ActiveAsyncRegion => {
    const { resolution, journal, raw, compressionView, withholding, nativeCompactedMessageIds } = input

    if (resolution.kind === "absent") {
        return resolution.detail === undefined
            ? { kind: "absent", request: resolution.request, reason: resolution.reason }
            : { kind: "absent", request: resolution.request, reason: resolution.reason, detail: resolution.detail }
    }

    const { target, key, prefix, suffix } = resolution

    if (compressionView.omittedMessageIds.has(target.parentMessageId)) {
        return { kind: "bodyless", target, reason: "callback-parent-omitted" }
    }
    if (withholding.withheldRegionKeys.has(key)) return { kind: "bodyless", target, reason: "overflow-withheld" }
    if (nativeCompactedMessageIds.has(target.parentMessageId)) {
        return { kind: "bodyless", target, reason: "native-compacted" }
    }

    const revision = selectSurvivingRegionRevision(
        journal,
        raw,
        input.fingerprintOrderedPartIds,
        input.commitSurvives,
    )
    if (!revision) {
        return { kind: "raw", target, canonicalPartText: prefix + resolution.body + suffix, body: resolution.body }
    }

    if (revision.representation.kind === "extract-distill") {
        const body = revision.representation.text
        return { kind: "journal-body", target, canonicalPartText: prefix + body + suffix, body }
    }

    // ENVELOPE-PRESERVING PRUNE: the body tag and every byte outside it remain, and only the
    // interior is replaced (§3.4). The stub is CP-038's own vocabulary rather than a second
    // sentence for the same act — an agent that pruned a tool output and a region should read the
    // same words, and minting a synonym here would be two vocabularies for one meaning.
    return {
        kind: "journal-prune",
        target,
        canonicalPartText: prefix + REMOVED_TOOL_OUTPUT_REPLACEMENT + suffix,
    }
}

/* ============================================================================================ *
 * OPERATION MATRIX — total and single-valued over async regions (CP-040 §3.5.5)
 * ============================================================================================ */

/**
 * The sibling of `classifyOperation`, and the reason AM-6's allowlist must be keyed by OCCURRENCE
 * CLASS rather than by file (§3.5.4): one resolver/materializer/matrix PER CLASS, not one
 * function capable of every class. That is a parameterization of AM-6's single authority, not a
 * relaxation of it.
 *
 * REPRESENTATION-LEVEL, LIKE ITS SIBLING — it says what the occurrence's current form permits,
 * never who is permitted. Promotion is a separate authority axis consuming `regionGrantKey`, and
 * `classifyOperation` does not consult protection either. §3.5.5's "after promotion" column
 * describes the authority gate that runs beside this, not a cell of it.
 *
 * `OperationRejectReason` is reused rather than extended: §3.5.5's parenthetical
 * `no-manageable-body` names the same condition CP-038 already calls `no-body`, and a synonym
 * would fork the reject vocabulary the result templates consume.
 */
export const classifyAsyncRegionOperation = (
    active: ActiveAsyncRegion,
    op: MatrixOperation,
): OperationClassification => {
    switch (active.kind) {
        case "absent":
            return { kind: "reject", reason: "target-absent" }

        // No bodyless form exposes a manageable body. Clearing withholding rematerializes from
        // fresh raw evidence plus the journal before body reach returns — there is no arm here
        // that resurrects raw.
        case "bodyless":
            return { kind: "reject", reason: "bodyless" }

        case "journal-prune":
            return op === "prune" ? { kind: "idempotent" } : { kind: "reject", reason: "no-body" }

        // An active extract-distill body is re-refinable FROM THE ACTIVE TEXT, and prunable to
        // the stub. Both rows are `supported` for the same reason the tool-output matrix gives:
        // re-managing must read what the model currently sees, never the raw underneath it.
        case "journal-body":
        case "raw":
            return op === "prune"
                ? { kind: "supported", transform: "stub" }
                : { kind: "supported", transform: "replacement" }
    }
}

/**
 * The canonical VISIBLE body of the region — what the model currently sees inside the tag.
 * `null` where the form exposes none. Representation-level: it says nothing about legality.
 */
export const getActiveRegionBody = (active: ActiveAsyncRegion): string | null =>
    active.kind === "raw" || active.kind === "journal-body" ? active.body : null

/**
 * The body an operation may act on — extract-distill's boundary-match source. Gated on the
 * matrix, so a pruned region's stub can never be handed to a re-distill as refinable content.
 * The operation parameter makes "call the matrix first" something a caller cannot skip rather
 * than a convention, exactly as `getManageableBody(active, op)` does for tool outputs.
 */
export const getManageableRegionBody = (active: ActiveAsyncRegion, op: MatrixOperation): string | null =>
    classifyAsyncRegionOperation(active, op).kind === "supported" ? getActiveRegionBody(active) : null

/** The complete canonical part text, or `null` where no live part is exposed. */
export const getActiveRegionPartText = (active: ActiveAsyncRegion): string | null =>
    active.kind === "raw" || active.kind === "journal-body" || active.kind === "journal-prune"
        ? active.canonicalPartText
        : null

/* ============================================================================================ *
 * CANONICAL WRITE — the durable-record direction (CP-040 §4.5, lane B5)
 * ============================================================================================ */

export type CanonicalRegionSkipReason =
    | "dropped"
    | "quarantined"
    | "no-surviving-revision"
    | "bodyless"
    | "missing-part"

export type CanonicalRegionWriteOutcome =
    | { kind: "write"; target: AsyncRegionTarget; canonicalPartText: string }
    | { kind: "skip"; reason: CanonicalRegionSkipReason }

export type CanonicalRegionWriteInput = {
    readonly record: AsyncRegionTargetEvidence | undefined
    readonly revisions: readonly AsyncRegionRevision[] | undefined
    readonly outcome: AsyncTaskReturnClassificationResult | undefined
    readonly raw: RawMessageIndex
    readonly compressionView: Pick<DerivedCompressionView, "omittedMessageIds">
    readonly withholding: AsyncRegionWithholdingView
    readonly nativeCompactedMessageIds: ReadonlySet<string>
    readonly fingerprintOrderedPartIds: (partIds: readonly string[]) => string
    /** Passed straight through to the materializer; see `AsyncRegionMaterializationInput`. */
    readonly commitSurvives?: (commit: CommitBoundary) => boolean
}

/**
 * THE ONLY WAY TO OBTAIN CANONICAL TEXT FOR A DURABLE REGION RECORD — and "only" is the design,
 * not a description of current callers.
 *
 * Lane B5's writer in `apply-management.ts` must not be able to reach a stored body without first
 * proving the target is still the target. B4's finding is why that is a real hazard rather than a
 * precaution: `materializeActiveAsyncRegion` selects a revision on `commitSurvives` ALONE, which
 * asks whether the AUTHORING act survives — never whether the raw bytes that act was authored
 * against are the bytes present now. A writer that called the materializer directly would replay
 * a stored body over whatever text now occupies that message and part.
 *
 * So corroboration is not a step the writer performs, it is the gate this function is built
 * around: `corroborateRegionRecord` runs before anything is resolved, and the classification the
 * slice is taken from comes back FROM that verdict rather than being re-narrowed afterwards. A
 * caller cannot skip it, because there is no other entry point that returns text.
 *
 * IDEMPOTENT BY CONSTRUCTION, not by a visited-set. `regionEvidenceMatches` compares
 * `canonicalTextSha256`, taken over the RAW callback text, so a part this writer has ALREADY
 * rewritten in the same array no longer hashes to the stored value and corroborates
 * `quarantined` instead. A second application in one process is therefore refused rather than
 * nesting an envelope inside itself — §12.2's "offset applied twice" row, closed by the hash that
 * was already there. On the ordinary path the array is OpenCode's per-step rebuild from SQLite,
 * so the text is raw again every transform and the write applies cleanly.
 *
 * THE `raw` ARM IS A SKIP, NOT A WRITE. With no surviving revision the materializer returns the
 * callback's own raw bytes; writing those back is a no-op that would still appear in the mutation
 * inventory as though something had changed.
 */
export const canonicalRegionWriteFor = (
    input: CanonicalRegionWriteInput,
): CanonicalRegionWriteOutcome => {
    const { record, revisions, outcome, raw } = input

    if (!record?.target) return { kind: "skip", reason: "dropped" }
    if (!revisions?.length) return { kind: "skip", reason: "no-surviving-revision" }

    const verdict = corroborateRegionRecord(record, outcome)
    if (verdict.kind !== "corroborated") return { kind: "skip", reason: verdict.kind }

    const rawParent = raw.messagesById.get(record.target.parentMessageId)
    if (!rawParent) return { kind: "skip", reason: "dropped" }

    // First part only, exactly as the ref direction requires it (§1.4 cardinality): a callback's
    // region can only ever be its first text part, and a co-part never becomes a target.
    const parts = Array.isArray(rawParent.parts) ? rawParent.parts : []
    const rawPart = parts[0] as DeepReadonly<TextPart> | undefined
    if (!rawPart || rawPart.id !== verdict.witness.partId || rawPart.type !== "text") {
        return { kind: "skip", reason: "missing-part" }
    }

    const resolution = presentResolvedRegion(
        record.target.parentMessageId,
        verdict.witness,
        verdict.classification,
        rawParent,
        rawPart,
        record.sourceDescription ?? "",
    )

    const active = materializeActiveAsyncRegion({
        resolution,
        journal: revisions,
        raw,
        compressionView: input.compressionView,
        withholding: input.withholding,
        nativeCompactedMessageIds: input.nativeCompactedMessageIds,
        fingerprintOrderedPartIds: input.fingerprintOrderedPartIds,
        commitSurvives: input.commitSurvives,
    })

    if (active.kind === "raw") return { kind: "skip", reason: "no-surviving-revision" }

    const canonicalPartText = getActiveRegionPartText(active)
    if (canonicalPartText === null) return { kind: "skip", reason: "bodyless" }

    // The DERIVED target, not the stored one. They agree by corroboration, and taking the derived
    // one keeps the write addressed by what was just proven rather than by what was persisted.
    return { kind: "write", target: resolution.target, canonicalPartText }
}

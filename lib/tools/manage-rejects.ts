import type { ActiveOutput, ExternalBodylessReason, MatrixOperation } from "../state/types"
import { classifyOperation } from "../messages/active-representation"
import type {
    ActiveAsyncRegion,
    AsyncRegionAbsenceReason,
    AsyncRegionBodylessReason,
} from "../messages/async-task-return"
import { classifyAsyncRegionOperation, DECLINED_PRIOR_OUTPUT } from "../messages/async-task-return"

/**
 * CP-038 §4.15.6 — the per-ref reject strings for `extract-distill` and `prune`.
 *
 * What this replaces: `distill.ts` returned one `Invalid ref: …` string from six separate
 * sites that already knew which cause had fired, and `prune-shared.ts` returned a single
 * batch verdict — `Invalid refs provided: [a, b, c]` — for a whole call. §4.15.6 requires
 * reasons "accumulated per target rather than one batch verdict", because the batch
 * combines execution, never verdicts.
 *
 * ## Why the matrix gates and the variant speaks
 *
 * `classifyOperation` decides WHETHER an occurrence rejects; the §2.13 variant supplies
 * WHICH string, because only the variant carries the detail a truthful string needs — a
 * nonterminal's `status`, a legacy replacement's `form`, an active prune's representation.
 * The two cannot drift: §2.11 is single-valued, so each (variant, op) pair has exactly one
 * classification, and the switches below are over that same closed union with a `never`
 * exhaustiveness check. Re-deriving the verdict here instead of consulting the matrix is
 * precisely the "second opinion" §2.11 forbids.
 *
 * ## Two strings authored beyond §4.15.6's enumeration, and why
 *
 * §4.15.6 lists causes, not matrix cells, and two reachable cells fall between its lines.
 * Both are filled by the CP's own stated method for exactly this — the "restore-the-sibling
 * move" it used to replace `hard-guarded` with the two plain causes §4.15.5 already had —
 * recombining approved fragments rather than minting vocabulary:
 *
 * 1. `extract-distill` on an ordinary prune stub → §2.11 row 5 `reject(no-body)`. §4.15.6
 *    gives `prune`'s sibling (`already a stub — nothing to prune.`) but not this one. It
 *    becomes reachable the moment §4.15.5's defect-2 fix lands: a pruned stub stops being a
 *    promote reject, and under one binary authority a promoted stub is targetable by every
 *    management operation. Verb swapped, nothing else.
 * 2. `prune` on a migrated edit/write replacement → §2.11 row 4 `reject(legacy-opaque)`.
 *    §4.15.6 names only the question specialisation (`a distilled question keeps its
 *    distillation — nothing further to prune.`). Reachable in any migrated session holding a
 *    visible v3 edit/write replacement (§16). Built from that line's own shape plus
 *    §4.15.6's own `a migrated ${form} replacement` noun.
 *
 * Both are flagged as authored-beyond-spec rather than presented as approved text.
 */

const check = (_: never): never => _

/**
 * CP-ctx-087 C6 — the phase gate's refusal, single-homed for the eleven throw sites in compress,
 * extract-distill, prune and execute-management (entry checks, and late checks after the phase
 * closed while the call awaited). It states the condition, which is true at every site; the old
 * wording called a late-checked invocation invalid when it was valid when made.
 * "respect phase boundaries" stays exact: the system prompt binds that phrase to Phase Discipline.
 */
export const PHASE_GATE_REFUSAL = "No management phase is open; respect phase boundaries."

// --- Causes resolved BEFORE the matrix (identity and authority, not form) ------------------
//
// These four are not §2.11 rows. Identity failures happen while resolving a ref to an
// occurrence, and authority is the protected/eligible grant — a permission question the
// matrix deliberately does not answer. They are shared verbatim by both tools because the
// cause is identical in both; §4.15.5 states the same two guards with `promotable` for the
// action that failed there.

/**
 * CP-040 §3.5.2 — RETIRED: the `isExposedRegionRef` special case that used to live here.
 *
 * The wave-end audit (fix 3) added a region branch to `identityReject` because a region ref
 * fell through to the generic string below, which used to send the agent to a display surface
 * that could never contain a region. A cause that sends the reader somewhere the answer
 * cannot be is worse than a bare refusal.
 *
 * THAT INTENT IS PRESERVED AND STRENGTHENED, not reversed. The misdirection is now prevented by
 * DISPATCH rather than by a special-cased string: both body tools split their refs with
 * `bodyToolLane` before the admission lookup, so a region-shaped ref that names no synchronous
 * output never reaches `identityReject` and instead earns one of the region causes below. A minted
 * CallID fragment can itself be region-shaped, so the synchronous lookup goes first (CP-ctx-061
 * §3.1). That is strictly better — the old branch could only describe a reach the region did not
 * have, while dispatch gives it the reach and then reports truthfully on the outcome.
 *
 * AND THE BRANCH HAD TO GO, not merely become redundant: its text asserted an async task
 * return's region "is not addressable by a body tool", which this lane makes FALSE. A dead
 * branch stating a false capability is a trap for the next reader, and the type system cannot
 * flag it.
 *
 * The gating distinction the retired branch drew — exposed tag versus merely region-SHAPED — is
 * not lost either. It moved to where it can be answered properly: `resolveAsyncRegion` compares
 * the requested tag against the tag CLASSIFICATION actually reports, so `msg0042-foo_bar` earns
 * `region-not-exposed` from evidence rather than from a hardcoded list.
 */
export const identityReject = (ref: string): string =>
    `${ref}: no matching tool output.`

/**
 * CP-ctx-066 P6(b) — a ref naming an output still inside the step hold.
 *
 * `identityReject` is false for it: the output is in the conversation, but the tool cache admits
 * an output only once its hold clears (`tool-cache.ts:100-102`), and the address map is built from
 * that cache. The text was the one `icm-cmd promote` already gave for the same case, moved here
 * so extract-distill, prune and promote share one wording.
 *
 * CP-ctx-087 C10 replaced its ending, which told the agent no action was needed: in extract-distill and prune the ref
 * was NOT staged, so it read as though the operation would finish by itself. The text must hold in
 * all three callers. "Clears on its own" implies the retry; "promotion does not lift it" is the
 * fact the old phrase meant in promote (which grants over protection, never over recency) and
 * stops the body tools' reader from promoting the held output. No directive: "name it again" is
 * right for the body tools but would send promote's reader to promote again.
 */
export const stepHeldReject = (ref: string): string =>
    `${ref}: delivered too recently to manage; step protection clears on its own, and promotion does not lift it.`

/* --- CP-040 §3.5.5 — async-callback region causes ------------------------------------------ *
 *
 * Authored by RECOMBINING the vocabulary `promote` already uses for this class rather than
 * minting a second one for the same facts — the same "restore-the-sibling" move this file's
 * header describes. An agent that promoted a callback and then pruned its region should meet one
 * vocabulary, not two descriptions of one envelope.
 */

/**
 * A region ref that resolved to no actionable target. One cause per outcome, because these are
 * answers the agent must tell apart: "you named a region this envelope does not expose" and "this
 * task has not finalized yet" call for different next moves, and a shared string would hide that.
 */
export function regionAbsenceReject(
    ref: string,
    reason: AsyncRegionAbsenceReason,
    detail?: string,
    exposedRegion?: string,
): string {
    // The DECLINE first: §10.3 requires it be distinguishable from an ordinary negative, and it
    // rides `detail` rather than its own reason arm so the union stays the size §3.5.1 sets.
    if (detail === DECLINED_PRIOR_OUTPUT) {
        return `${ref}: this task return carries prior output alongside its outcome — it exposes no region. It is still compressible as a whole message.`
    }
    if (detail === "source-task-not-finalized") {
        return `${ref}: this task has not finalized yet — its return exposes no region until it does.`
    }

    switch (reason) {
        case "missing-target": {
            if (detail !== "region-not-exposed") {
                return `${ref}: no message with that ref — check it against the \`<icm-id>\` tags.`
            }
            // §3.2's second cause: the scale was right and the TAG was wrong. It names the ref
            // that would have worked, because the resolver was holding it — a rejection that
            // withholds an address it already has teaches less than it could, at exactly the
            // moment the agent needs it. The prior wording deferred to "check its promote
            // result", which is a lookup this sentence can simply answer.
            const messageRef = ref.slice(0, ref.indexOf("-"))
            const named = ref.slice(ref.indexOf("-") + 1)
            return exposedRegion
                ? `${ref}: this callback exposes no region named "${named}" — its one region is ${messageRef}-${exposedRegion}.`
                : `${ref}: this callback exposes no region named "${named}".`
        }
        case "missing-parent":
            return `${ref}: that message is no longer in this session's history.`
        case "missing-part":
            return `${ref}: that message's first part is not the classified callback part.`
        case "not-host-recorded":
            // §3.1.2 rule 2. Visible and counted, deliberately not addressable — so the agent is
            // told what it CAN do rather than left to retry an address that will never resolve.
            return `${ref}: this content is visible but not recorded in session history, so it cannot be targeted. Compress can still fold its message.`
        case "uncorrelated":
            return `${ref}: this message is not a recognized async task return.`
        case "ambiguous":
            return `${ref}: this task return could not be matched to exactly one task, so no region is addressable. It is still compressible as a whole message.`
        case "malformed":
            return `${ref}: this message is not a well-formed async task return.`
        case "integrity-mismatch":
            return `${ref}: this task return's stored record no longer matches its content — it has been quarantined.`
        case "fork-filtered":
            return `${ref}: this task return does not belong to the current session lineage.`
        default:
            return check(reason)
    }
}

/**
 * §3.2's FIRST cause: the agent addressed the right message at the wrong SCALE.
 *
 * A bare `msgNNNN` at a body tool is not a missing tool output, and saying so would name no
 * reachable target for a form that can never carry one. That is the same misdirection shape
 * the wave-end audit repaired at the promotion surface. What it did wrong is structural and
 * correctable in one step, so the cause names the step.
 *
 * The two branches teach different corrections, which is why this is not one sentence:
 *
 *  - a CLASSIFIED CALLBACK gets §3.2's exact teaching, naming the region ref that reaches its
 *    returned content — the agent is one keystroke from success and the cause supplies it;
 *  - any other message gets the general form, because the compound ref it needs is built from
 *    a CallID it reads off its own transcript, and inventing a specific address here would be
 *    guessing.
 *
 * This is the counterpart of `regionAuthorityReject`'s asymmetry, from the other direction:
 * promotion takes the message ref, body tools take the compound ref, and each rejection names
 * the form ITS surface accepts rather than the one the agent happened to type.
 */
export const scaleMismatchReject = (ref: string, toolName: string, exposedRegion?: string): string =>
    exposedRegion
        ? `${ref}: names a message; ${toolName.toLowerCase()} takes ${ref}-${exposedRegion} for this callback's returned content.`
        : `${ref}: names a message; ${toolName.toLowerCase()} takes a compound ref naming an output inside it.`

/**
 * Promotion is MESSAGE-scale while management is region-scale (§6.1 S40-2), so this names the
 * message ref — `icm-cmd promote msg0042`, never `promote msg0042-task_result`. Telling the
 * agent to promote the address it just used would be a command that fails, at the exact moment
 * it is trying to recover.
 */
export const regionAuthorityReject = (
    ref: string,
    messageRef: string,
    promotionEnabled: boolean,
    taskCompressAnchored: boolean,
): string => {
    if (promotionEnabled) {
        return `${ref}: protected — run \`icm-cmd promote ${messageRef}\` first.`
    }
    return taskCompressAnchored
        ? `${ref}: protected — promotion is disabled in this configuration.`
        : `${ref}: protected — promotion is disabled in this configuration; this return does not anchor its message against compress.`
}

/** The §3.5.5 matrix's per-form cause, or `null` when the operation is `supported`. */
export function regionMatrixReject(
    ref: string,
    active: ActiveAsyncRegion,
    op: MatrixOperation,
): string | null {
    const classification = classifyAsyncRegionOperation(active, op)
    if (classification.kind === "supported") return null

    switch (active.kind) {
        case "absent":
            return regionAbsenceReject(ref, active.reason, active.detail)
        case "bodyless": {
            // Bound to a standalone value before switching. Exhausting the four reasons narrows
            // `active` ITSELF to `never` in the default arm, so `check(active.reason)` fails on
            // the property access rather than on the exhaustiveness it is there to assert.
            const reason: AsyncRegionBodylessReason = active.reason
            switch (reason) {
                case "overflow-withheld":
                    return `${ref}: no live body to ${op === "prune" ? "prune" : "distill"} (its return was withheld to keep the request sendable).`
                case "storage-only":
                    return `${ref}: no live body to ${op === "prune" ? "prune" : "distill"} (its return is in storage only).`
                case "callback-parent-omitted":
                    return `${ref}: this task return's message is already folded into a compressed block — its region is no longer live.`
                case "native-compacted":
                    return `${ref}: this task return was removed by native compaction — its region is no longer live.`
                default:
                    return check(reason)
            }
        }
        case "journal-prune":
            // `idempotent` for prune, `no-body` for extract-distill. Both borrow the tool-output
            // stub wording verbatim, verb swapped — one meaning, one sentence.
            return op === "prune"
                ? `${ref}: already a stub — nothing to prune.`
                : `${ref}: already a stub — nothing to distill.`
        case "raw":
        case "journal-body":
            // §3.5.5 rows 1-2: supported. `regionMatrixReject` returns before reaching here.
            return null
        default:
            return check(active)
    }
}

export const authorityReject = (
    ref: string,
    promotionEnabled: boolean,
    compressAnchored: boolean,
): string => {
    if (promotionEnabled) return `${ref}: protected — run \`icm-cmd promote ${ref}\` first.`
    return compressAnchored
        ? `${ref}: protected — promotion is disabled in this configuration.`
        : `${ref}: protected — promotion is disabled in this configuration; this output does not anchor its containing message against compress.`
}

export const protectedFileReject = (ref: string): string =>
    `${ref}: protected file path — not manageable.`

export const userMessageReject = (ref: string): string => `${ref}: user message — not manageable.`

// --- §2.11-derived causes -----------------------------------------------------------------

/**
 * The per-ref reject for a matrix-rejected or idempotent occurrence, or `null` when §2.11
 * reports the operation `supported` — in which case the caller must proceed, not report.
 *
 * `idempotent` is reported here rather than staged: a prune of an occurrence already in its
 * minimal form would add a no-op to the queue and spend the agent's execution on nothing.
 */
export function matrixReject(
    ref: string,
    active: ActiveOutput,
    op: MatrixOperation,
): string | null {
    if (classifyOperation(active, op).kind === "supported") return null
    return op === "prune" ? pruneReject(ref, active) : extractDistillReject(ref, active)
}

function extractDistillReject(ref: string, active: ActiveOutput): string {
    const questionCause = `${ref}: a question output keeps its answer verbatim and can't be extract-distilled; prune scrubs its inputs instead.`
    const errorCause = `${ref}: an error output can't be extract-distilled; prune scrubs its inputs and keeps the error.`
    const editWriteCause = `${ref}: an edit/write output has no distillable body; prune removes the whole part.`

    switch (active.kind) {
        case "absent":
            return identityReject(ref)
        case "external-bodyless": {
            const reason: ExternalBodylessReason = active.reason
            switch (reason) {
                case "compressed-parent":
                    return `${ref}: its containing message is already folded into a compressed block — its output body is no longer live.`
                case "overflow-withheld":
                    return `${ref}: no live body to distill (its output was withheld to keep the request sendable).`
                case "storage-only":
                    return `${ref}: no live body to distill (its output is in storage only).`
                case "native-compacted":
                    return `${ref}: this output was removed by native compaction — its body is no longer live.`
                default:
                    return check(reason)
            }
        }
        case "nonterminal":
            return `${ref}: still ${active.status} — manage it once it has completed.`
        case "legacy-opaque-question":
        case "legacy-opaque-edit-write":
            return `${ref}: a migrated ${active.form} replacement can't be re-refined; compress can still fold its containing message.`
        case "journal-part-removed":
            return `${ref}: this part was already removed — nothing to distill.`
        case "journal-prune":
            switch (active.representation.kind) {
                case "ordinary-stub":
                    // Authored sibling (1) — see the header note.
                    return `${ref}: already a stub — nothing to distill.`
                case "question-input-scrub":
                case "question-error-input-scrub":
                    return questionCause
                case "error-input-scrub":
                    return errorCause
            }
        // eslint-disable-next-line no-fallthrough -- every representation above returns
        case "raw-terminal":
            switch (active.form) {
                case "question-completed":
                    return questionCause
                case "ordinary-error":
                case "question-error":
                    return errorCause
                case "edit-completed":
                case "edit-error":
                case "write-completed":
                case "write-error":
                    return editWriteCause
                case "ordinary-completed":
                    // §2.11 row 6: supported. `matrixReject` returns before reaching here.
                    return identityReject(ref)
            }
        // eslint-disable-next-line no-fallthrough -- every form above returns
        case "journal-body":
            // §2.11 row 6: supported (re-distill from the active text).
            return identityReject(ref)
        default:
            return check(active)
    }
}

function pruneReject(ref: string, active: ActiveOutput): string {
    const alreadyMinimal = `${ref}: already reduced to its minimal form — nothing further to prune.`

    switch (active.kind) {
        case "absent":
            return identityReject(ref)
        case "external-bodyless": {
            const reason: ExternalBodylessReason = active.reason
            switch (reason) {
                case "compressed-parent":
                    return `${ref}: its containing message is already folded into a compressed block — its output body is no longer live.`
                case "overflow-withheld":
                    return `${ref}: no live body to prune (its output was withheld to keep the request sendable).`
                case "storage-only":
                    return `${ref}: no live body to prune (its output is in storage only).`
                case "native-compacted":
                    return `${ref}: this output was removed by native compaction — its body is no longer live.`
                default:
                    return check(reason)
            }
        }
        case "nonterminal":
            return `${ref}: still ${active.status} — manage it once it has completed.`
        case "legacy-opaque-question":
            return `${ref}: a distilled question keeps its distillation — nothing further to prune.`
        case "legacy-opaque-edit-write":
            // Authored sibling (2) — see the header note.
            return `${ref}: a migrated ${active.form} replacement keeps its text — nothing further to prune.`
        case "journal-part-removed":
            return alreadyMinimal
        case "journal-prune":
            return active.representation.kind === "ordinary-stub"
                ? `${ref}: already a stub — nothing to prune.`
                : alreadyMinimal
        case "raw-terminal":
        case "journal-body":
            // §2.11 rows 5-6: prune is supported on every raw form and on an active
            // distillation. `matrixReject` returns before reaching here.
            return identityReject(ref)
        default:
            return check(active)
    }
}

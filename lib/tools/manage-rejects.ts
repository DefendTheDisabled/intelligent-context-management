import type { ActiveOutput, MatrixOperation } from "../state/types"
import { classifyOperation } from "../messages/active-representation"
import { parseCompoundRef } from "../ref-grammar"
import { EXPOSED_ASYNC_REGION_TAGS } from "../messages/async-task-return"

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

// --- Causes resolved BEFORE the matrix (identity and authority, not form) ------------------
//
// These four are not §2.11 rows. Identity failures happen while resolving a ref to an
// occurrence, and authority is the protected/eligible grant — a permission question the
// matrix deliberately does not answer. They are shared verbatim by both tools because the
// cause is identical in both; §4.15.5 states the same two guards with `promotable` for the
// action that failed there.

/**
 * CP-040 wave-end fix 3 — an exposed region ref earns its own cause, because the generic one
 * misdirects for this class specifically.
 *
 * `msg0042-task_result` is compound-SHAPED but is not a compound ref. It names a region inside
 * an async task return: a SIBLING occurrence domain with no callID and therefore no
 * `manageableIdMap` entry, so it reaches identity resolution and fails it. The generic string
 * below then tells the agent to "check the compound ref against <manageable-outputs>" — a list
 * that can never contain a region, because the list enumerates tool outputs. An agent that took
 * that advice would re-read the list, not find it, and conclude it had mistyped a ref it typed
 * correctly. A cause that sends the reader somewhere the answer cannot be is worse than a bare
 * refusal.
 *
 * GATED ON THE EXPOSED SET, not on the region PRODUCTION. `classifyCompoundRefFragment` answers
 * "region-shaped", which `msg0042-foo_bar` also satisfies — and there is no such region, so the
 * honest answer for it is the unresolved-ref one. Only a tag the envelope actually exposes gets
 * told about a reach it actually has. This is the same discipline `exposedRegionTagCollides`
 * applies: assert over the exposed set rather than over the grammar that admits it.
 *
 * Single-homed here because every body-tool path funnels identity failure through
 * `identityReject` — prune's loop, extract-distill's sites, and the matrix's `absent` cell.
 */
const isExposedRegionRef = (ref: string): boolean => {
    const parsed = parseCompoundRef(ref)
    return parsed !== null && EXPOSED_ASYNC_REGION_TAGS.includes(parsed.fragment)
}

export const identityReject = (ref: string): string =>
    isExposedRegionRef(ref)
        ? `${ref}: an async task return's region is not addressable by a body tool. Promote its message and compress folds the region with it.`
        : `${ref}: no matching tool output — check the compound ref against <manageable-outputs>.`

export const authorityReject = (ref: string): string =>
    `${ref}: protected — run \`icm-cmd promote ${ref}\` first.`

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
export function matrixReject(ref: string, active: ActiveOutput, op: MatrixOperation): string | null {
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
        case "external-bodyless":
            return `${ref}: no live body to distill (its output is in storage only).`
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
        case "external-bodyless":
            return `${ref}: no live body to prune (its output is in storage only).`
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

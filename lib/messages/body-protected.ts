/**
 * §5.2's `body-protected` overlay, composed from §5.1's admission inputs.
 *
 * WHY THIS IS NOT IN THE CENSUS. §2's census is pure over presented text: it consults no
 * configuration, no grants and no policy, which is what lets it be tested by content alone.
 * §5.1 opens by saying "there is no single existing resolver that answers 'may this be managed,'
 * and treating one as though it were is the error this section prevents." Authority is composed
 * from twelve named inputs. Keeping that composition in its own module is that sentence in
 * structural form: the census cannot accidentally acquire an opinion about authority, and this
 * module cannot accidentally recount text.
 *
 * THE DEFINITION, TAKEN LITERALLY (§5.2). `body-protected` is the deduplicated union of current
 * counted payload units affected by at least one enabled, representation-supported body operation
 * whose applicable grant is missing. Three conjuncts per (unit, operation) pair, and every one of
 * them decides a real confusable case:
 *
 *   1. ENABLED      - the operation exists for this agent (`resolveManagementCapabilities`).
 *   2. SUPPORTED    - `classifyOperation(active, op).kind === "supported"`, and ONLY that.
 *                     `idempotent` is not supported and `reject` is not supported, which is
 *                     exactly why §5.2 says "bodyless, idempotent and no-body forms contribute
 *                     nothing" - a journal-prune under prune classifies `idempotent`, so a
 *                     pruned occurrence is not body-protected merely by existing.
 *   3. GRANT MISSING - and only the grant relations §5.2 names: output/region body policy,
 *                     journal-body re-refinement, and block-prune protection.
 *
 * WHAT IS DELIBERATELY NOT COUNTED, each because a naive implementation would count it:
 *
 *   - FILE HOLDS, STEP HOLDS, USER-MESSAGE CONTAINMENT. All three make an occurrence ineligible
 *     (`inject.ts:367-368`, `:369-373`, `:376-383`), and none of them is a missing GRANT. §5.2's
 *     own row: "Protected-tool hold vs. file-pattern hold - both are real; only the first is in
 *     `body-protected`." A file hold is not promotion-releasable at all, so reporting it here
 *     would imply a release this column explicitly does not promise.
 *   - WITHHELD BODIES. Withholding yields `external-bodyless`, which `classifyOperation` rejects,
 *     so conjunct 2 already excludes them. Stated because §5.1 lists withheld membership as a
 *     separate input and a reader may expect a separate test; the form gate subsumes it.
 *   - CONTAINER HOLDS. `tools.compress.protectedTools` is a DIFFERENT LIST from
 *     `tools.settings.protectedTools`, and compress anchoring is message-scale. §5.1: "body reach
 *     and container reach are different questions." This module never reads the compress list.
 *
 * REACH IS PER FORM, NOT PER OCCURRENCE. §5.2: "Merely owning a supported occurrence does not put
 * every unit of that occurrence in this column." The classifier's `transform` names the CHANNEL
 * reach for most rows, read off the existing type rather than re-derived here - but `input-scrub`
 * is MEMBER-level and form-specific, so that row alone consults the form (`inputScrubReach`):
 *
 *   stub | replacement  -> the RESULT unit(s) only. A raw protected Task with a 20K input and a
 *                          10K result contributes 10K, not 30K.
 *   input-scrub         -> only the input values the scrub REALLY rewrites: `questions` on a
 *                          question-completed form, every string-valued member on the error
 *                          forms. Never the framing spans, never an untouched sibling member.
 *   full-part-removal   -> every unit of the present part (edit/write forms only).
 *
 * Regions reach the interior (`callback-region`), never the retained envelope. Blocks reach the
 * carrier, and ONLY under prune: `utils.ts:567-569` records that a block has no extract-distill
 * reach to grant at all, so there is no distill limb to write.
 */

import type { ActiveOutput, ActiveRepresentationTable, MatrixOperation } from "../state/types"
import { classifyOperation } from "./active-representation"
import { classifyAsyncRegionOperation, type ActiveAsyncRegion } from "./async-task-return"
import type { Unit } from "./context-observation"

/**
 * §5.1's composed admission inputs, named rather than inferred.
 *
 * `grants` is the ONE grant store (`state.promotedCallIds`, CP-038 RA-1 - no second store, no
 * parallel grant). Three key shapes share it: a bare raw callID for tool outputs, `region:...`
 * from `regionGrantKey`, and `block:<n>` from `blockGrantKey`. The caller mints region keys
 * because the grant store is authority and this module must not invent an address into it;
 * block keys are a pure function of the block id and are formed here.
 */
export interface AdmissionInputs {
    /** From `resolveManagementCapabilities` - config AND per-agent host deny, not raw config. */
    readonly enabled: { readonly prune: boolean; readonly distill: boolean }
    /** Form / operability for tool outputs. Absent entry = no live body = no contribution. */
    readonly active: ActiveRepresentationTable
    /**
     * Form / operability for callback regions, keyed by the same `regionKey` the census owns.
     *
     * A SEPARATE MATRIX, deliberately. `classifyAsyncRegionOperation` is not the tool matrix with
     * different names: its `bodyless` arm gives `overflow-withheld` and `storage-only` ONE row
     * (`async-task-return.ts:1576-1577`), which is exactly why §5.1 records that `storage-only` is
     * reserved with no producer. Routing regions through the tool matrix would lose that.
     * An absent entry contributes nothing, on the same rule as an absent tool form.
     */
    readonly regionActive?: ReadonlyMap<string, ActiveAsyncRegion>
    /** `tools.settings.protectedTools` - the BODY list, never the compress list. */
    readonly protectedTools: readonly string[]
    /**
     * CP-ctx-067 Part A — the configuration of the two managed-content relations, read here only
     * through `reRefinementGrantRequired` and `compressedBlocksProtected`. REQUIRED rather than
     * optional, so a caller cannot omit them and silently get "unprotected".
     */
    readonly protectedDistilledOutputs: boolean
    readonly protectedCompressedBlocks: boolean
    /** Reset's all-promoted state: satisfies every grant relation at once. */
    readonly allPromoted: boolean
    /** `state.promotedCallIds`, holding all three key shapes. */
    readonly grants: ReadonlySet<string>
    /**
     * Granted regions, in the `asyncRegionKey` domain THIS module's region owners carry.
     *
     * A SEPARATE SCOPE, already converted by the caller, and that is the whole point. `grants`
     * above holds `regionGrantKey`'s `region:<len>:...` form for regions, which never compares
     * equal to the `asyncRegionKey` a `callback-region` unit's owner carries - so asking `grants`
     * directly (as this module did) misses every time while reading as a plain set lookup. The
     * conversion belongs to whoever holds both encodings, which is the adapter: it derives the
     * grant key and the census key from the same three fields, so it can answer "is this region
     * granted?" once and hand the answer over in the domain asked here.
     *
     * Absent means NO REGION GRANTS, a known zero - not "unwalked". Region evidence availability
     * is carried by `regionActive` instead, on the supplying-means-walked rule above.
     */
    readonly regionGrants?: ReadonlySet<string>
    /** Tool name for a raw callID, for the protected-name test. */
    readonly toolNameFor: (callId: string) => string | undefined
}

/** `blockGrantKey`'s shape (`utils.ts:573`), formed locally: a pure function of the id. */
const blockGrantKeyOf = (blockId: number): string => `block:${blockId}`

/**
 * §5.2 source 1's SECOND relation — journal-body RE-REFINEMENT — asked as a pure FORM question.
 *
 * ONE PREDICATE, TWO SURFACES, AND THAT IS WHY IT IS A FUNCTION RATHER THAN A LITERAL. §5.2's
 * `body-protected` column (`toolGrantMissing`/`regionGrantMissing` below) and §5.3's `enumerate`
 * row (`enumerate.ts#toolAuthority`/`#regionAuthority`) ask the SAME relation over the SAME forms.
 * They did not: the row implemented only source 1's tool-NAME half, so ICM's own extract-distilled
 * content — counted in `body-protected` and requiring a grant before any body tool will touch it
 * (`inject.ts:574`) — rendered with no `protected:` field at all, which §5.3 line 679 defines as a
 * positive statement of eligibility. Writing `kind === "journal-body"` in a third place is how that
 * divergence returns; call this instead.
 *
 * IT DOES NOT CONSULT THE TOOL NAME, and that asymmetry is load-bearing rather than incidental.
 * §5.1's Tool-cache row: FIFO eviction hides the name while "a journal body's re-refinement
 * relation, which never consults the name, stays fully decidable. Eviction's effect is therefore
 * FORM-DEPENDENT". That is why `toolGrantMissing` can answer `"unknown"` for one form and a decided
 * boolean for another — and why `toolAuthority` asks this ABOVE its dead-address residual.
 *
 * FROZEN FACT, LIVE GRANT. `enumerate` runs out of band with no representation table, so the
 * observation spine freezes this ANSWER per occurrence (`SpineOccurrence.reRefinementGrantRequired`)
 * while the grant that releases it is read live at page time — the same split `SpineOccurrence.step`
 * records for step holds. The form is immutable history of that transform; authority is not frozen.
 *
 * `undefined` is NOT a journal body: no live representation is recorded, so this relation has
 * nothing to bar. **But the two callers then diverge, and that divergence is accepted rather than
 * designed.** Where the form is genuinely unavailable — only `regionActive`, and only on a host
 * storage-read failure — this column routes the unit into `unknown` and renders `partial`
 * (`bodyProtectedUnits`, the `regionActive === undefined` arm), while the `enumerate` row has no
 * unknown channel: it emits no `protected:` field, which `system.md:17` defines as eligible. So the
 * row states eligibility where the column states ignorance. Per the user's 2026-09-15 ruling that
 * corner gets the default and no machinery — see `SpineOccurrence.reRefinementGrantRequired` and
 * `buildObservationSpine`'s `regionActive` input for the reachability evidence and the intended
 * failure surface. Do not "unify" these two by teaching this predicate a third state.
 *
 * CONFIGURABLE SINCE CP-ctx-067 PART A. The relation now holds only while
 * `protectedDistilledOutputs` is on (`distilledOutputsProtected`); under the shipped default it is
 * off and a journal body is managed directly, subject to the tool-name relation like any other
 * output. This function stays the ONE home of the relation: every site that used to test
 * `kind === "journal-body"` for protection calls it, including the spine that freezes its answer —
 * so the frozen answer already reflects the (init-only) configuration.
 */
export function reRefinementGrantRequired(
    active: { readonly kind: ActiveOutput["kind"] | ActiveAsyncRegion["kind"] } | undefined,
    protection: ManagedContentProtection,
): boolean {
    return distilledOutputsProtected(protection) && active?.kind === "journal-body"
}

/**
 * CP-ctx-067 Part A — the configuration the two managed-content relations read. `PluginConfig`
 * satisfies it, and so does `AdmissionInputs`, so each site passes whichever it holds.
 */
export interface ManagedContentProtection {
    readonly protectedDistilledOutputs?: boolean
    readonly protectedCompressedBlocks?: boolean
}

/**
 * Is extract-distilled content (a `journal-body` tool output or Task-return region) a protected
 * KIND in this configuration? The configuration half of `reRefinementGrantRequired`, exposed for
 * the one caller that needs the kind without a form: the prompt's conditional flags. Strict
 * `=== true`, so an absent key is the shipped default (unprotected), never truthy by accident.
 */
export function distilledOutputsProtected(protection: ManagedContentProtection): boolean {
    return protection.protectedDistilledOutputs === true
}

/**
 * CP-ctx-067 Part A — the BLOCK relation's one home: does pruning a compressed block, or naming
 * it in compress's `replace`, require a `block:<n>` grant? True exactly when
 * `protectedCompressedBlocks` is on. Every site that decides the block grant — compress `replace`,
 * block prune, promote, the census below and `enumerate`'s block row — asks this, and then
 * consults the grant (`allPromoted`, or `blockGrantKey` in the one store) only when it is true.
 *
 * What it does NOT govern: carrying a block with `(bN)`, which never needed a grant, and the
 * requirement to NAME a block in `replace` to rewrite it, which the compress schema enforces
 * whatever this returns. That explicit naming is the deliberate act; the grant was a second one.
 */
export function compressedBlocksProtected(protection: ManagedContentProtection): boolean {
    return protection.protectedCompressedBlocks === true
}

/**
 * §5.2's CONJUNCT 2 — "is this operation representation-supported for this form?" — per operation.
 *
 * WHY PER OPERATION AND NOT ONE BOOLEAN. `classifyOperation` diverges by operation for most raw
 * forms, not merely for the spent ones: `ordinary-error`, `question-completed`, `question-error`,
 * `edit-*` and `write-*` all report prune `supported` and extract-distill `reject`
 * (`active-representation.ts:655-680`). A single "body-operable" bit would collapse that and either
 * suppress a real prune protection or keep a false extract-distill one.
 *
 * WHICH TOOLS THAT ACTUALLY REACHES, measured rather than read off the S list. `classifyForm`
 * (`:147-151`) maps exactly three tool names off `ordinary` — `question`, `edit`, `write` — so only
 * those three of the seven pre-CP-ctx-067 S defaults (shipped S is now empty) have non-`ordinary`
 * COMPLETED forms; `task`,
 * `multiedit`, `apply_patch` and `skill` are `ordinary-completed`. The divergent population is
 * those three by name PLUS any tool whose call ERRORS, since `ordinary-error` is prune-only. An
 * earlier form of this comment claimed the S default "is populated with exactly those forms" — false
 * for four of seven, and exactly the co-extensive-lists trap grounding §3.3 documents for
 * `DEFAULT_PROTECTED_TOOLS` versus overflow's `STORAGE_ONLY_TOOLS`.
 *
 * ONLY `supported` COUNTS, which is conjunct 2 stated exactly: `idempotent` is not supported and
 * `reject` is not supported. A `journal-prune` stub is therefore operable under NEITHER body
 * operation — prune is `idempotent`, extract-distill is `reject`.
 *
 * WHAT IT IS FOR. §5.3 line 679 and §4.3's row-grammar row (line 487) both scope the row's silence
 * to "every enabled operation **that applies to its form**". So an arm that adds a body operation
 * must first ask whether that operation applies at all; otherwise the row reports a protection that
 * no grant, and no lifted hold, could ever convert into an available operation. `bodyProtectedUnits`
 * below already applies this conjunct before its grant relations; `enumerate`'s row did not, and
 * `tests/cp047-enumerate-rows.test.ts` pins the two in agreement across the whole form matrix.
 *
 * ABSENT FORM DEFAULTS TO OPERABLE, deliberately and in the opposite direction from
 * `reRefinementGrantRequired`'s `undefined`. There, absence cannot bar; here, absence must not
 * SUPPRESS — treating an unknown form as inoperable would silently drop protections the row
 * reports today, which is a regression rather than a correction. Unknown therefore preserves
 * current behaviour, and the row's other epistemic states (the dead-address residual) still apply.
 */
export interface BodyOperability {
    readonly distill: boolean
    readonly prune: boolean
}

/**
 * FROZEN, because it is a shared singleton handed straight to callers.
 *
 * `readonly` on `BodyOperability` is compile-time only, so an unfrozen module-level object returned
 * from every unknown-form lookup could be mutated once and poison every later caller in the
 * process — and the symptom would be occurrences silently reporting `{false, false}`, i.e. rows
 * dropping protections rather than raising anything. No mutation site exists today (searched), so
 * this is hardening, not a bug fix: in an ES module (always strict) a write now throws at the
 * offending line instead of corrupting a later, innocent read.
 *
 * COMPLETE ONLY WHILE `BodyOperability` STAYS FLAT. `Object.freeze` is shallow, and the interface
 * holds two booleans, so today it covers the whole value. Add a nested member later and the freeze
 * silently becomes partial while still READING as a guarantee — the same shape as the inverted
 * `regionAuthority` docblock this addendum corrects. Deepen the freeze with the type, or say here
 * that it no longer covers everything.
 *
 * It is NOT this incident's fix. The 8-failure run was caused by a concurrent audit mutation
 * editing this constant's literal value; freezing an object does not prevent editing its source.
 */
const OPERABLE_UNKNOWN: BodyOperability = Object.freeze({ distill: true, prune: true })

export function bodyOperabilityOf(active: ActiveOutput | undefined): BodyOperability {
    if (!active) return OPERABLE_UNKNOWN
    return {
        distill: classifyOperation(active, "extract-distill").kind === "supported",
        prune: classifyOperation(active, "prune").kind === "supported",
    }
}

/** The region sibling, through the region matrix — never the tool matrix (§5.2). */
export function regionBodyOperabilityOf(active: ActiveAsyncRegion | undefined): BodyOperability {
    if (!active) return OPERABLE_UNKNOWN
    return {
        distill: classifyAsyncRegionOperation(active, "extract-distill").kind === "supported",
        prune: classifyAsyncRegionOperation(active, "prune").kind === "supported",
    }
}

/**
 * Does `op` reach this unit, given the transform the classifier returned?
 *
 * Reads the transform rather than the form, so a future form that maps onto an existing
 * transform is handled without a new branch here.
 */
const NO_SCRUB_KEYS: ReadonlySet<string> = new Set<string>()

/**
 * Which input members a scrub would ACTUALLY replace on this form.
 *
 * AUDIT B2. 5.2 defines the affected-unit set as "that operation's real FORM-SPECIFIC reach ...
 * question/error scrubs affect their ACTUAL input values", and 5.4's row grammar requires a
 * question-input scrub row to render its own reachable size. One `input-scrub` transform spans
 * THREE forms carrying TWO different scrubs (`active-representation.ts:661-672`), so the transform
 * alone cannot name the reach - which is why this one row reads the form, against the general rule
 * above. Counting every input value here overstated the column by every untouched sibling member.
 *
 *   question-completed              -> `withScrubbedQuestions`  : `questions`, and only if defined
 *   question-error | ordinary-error -> `withScrubbedErrorInputs`: EVERY string-valued member
 */
function inputScrubReach(active: ActiveOutput): ReadonlySet<string> {
    const input: unknown = (active as { canonicalPart?: { state?: { input?: unknown } } }).canonicalPart?.state?.input
    if (input === null || typeof input !== "object" || Array.isArray(input)) return NO_SCRUB_KEYS
    const members = input as Record<string, unknown>
    if ((active as { form?: string }).form === "question-completed") {
        return members.questions !== undefined ? new Set(["questions"]) : NO_SCRUB_KEYS
    }
    const keys = new Set<string>()
    for (const [key, value] of Object.entries(members)) if (typeof value === "string") keys.add(key)
    return keys
}

function reaches(unit: Unit, transform: string, active: ActiveOutput): boolean {
    switch (transform) {
        case "stub":
        case "replacement":
            return unit.channel === "tool-result" || unit.channel === "tool-error"
        case "input-scrub":
            // The VALUES the scrub really rewrites - never the framing spans between them, and
            // never a sibling member it leaves untouched.
            if (unit.channel !== "tool-input") return false
            return unit.inputKey !== undefined && inputScrubReach(active).has(unit.inputKey)
        case "full-part-removal":
            return (
                unit.channel === "tool-input" ||
                unit.channel === "tool-input-framing" ||
                unit.channel === "tool-result" ||
                unit.channel === "tool-error"
            )
        default:
            return false
    }
}

/**
 * Is the applicable grant missing for this tool occurrence?
 *
 * Two distinct relations, and conflating them loses a confusable pair. A RAW body is protected
 * only by its tool NAME (`inject.ts:360-365`). A JOURNAL body needs a re-refinement grant
 * whatever its name (`inject.ts:576`) - which is why "raw S=0 body vs. S=0 journal body without
 * a re-refinement grant" read alike and must diverge.
 */
function toolGrantMissing(
    active: ActiveOutput,
    callId: string,
    inputs: AdmissionInputs,
): boolean | "unknown" {
    if (inputs.allPromoted) return false
    if (inputs.grants.has(callId)) return false
    // The re-refinement relation does not consult the tool name, so it stays DECIDABLE even when
    // the tool cache has evicted the entry. This is the asymmetry that makes eviction's effect
    // form-dependent, and the reason membership has an `unknown` set at all.
    if (reRefinementGrantRequired(active, inputs)) return true
    // CP-ctx-067 Part A — AN EMPTY BODY LIST DECIDES THE NAME RELATION WITHOUT THE NAME. No tool
    // name can be in an empty list, so an evicted entry is decidably unprotected rather than
    // `unknown`. Without this, eviction under the shipped (empty) default would render the column
    // `partial` for a question whose answer is already known.
    if (inputs.protectedTools.length === 0) return false
    const tool = inputs.toolNameFor(callId)
    if (tool === undefined) return "unknown"
    return configuredTool(inputs.protectedTools, tool)
}

/**
 * Is the applicable grant missing for this region?
 *
 * The exact sibling of `toolGrantMissing`, splitting on the SAME two relations that
 * `regionListEligible` splits on, and that correspondence is the point: region-list admission
 * and body-protection are one question asked from opposite sides, so they must not drift.
 * drift. A RAW region is protected only by its source task's tool NAME, which for a callback
 * region is always `task` (`inject.ts:505` decides it with the same literal). A JOURNAL body needs
 * a re-refinement grant whatever the name (`inject.ts:507`).
 *
 * THE MISSING NAME TEST WAS THE DEFECT. This arm previously went straight from the form gate to
 * the grant store, so every supported raw region counted as body-protected even when `task` was
 * not in the body list - reporting ordinary manageable mass under the protected column.
 *
 * Returns a plain boolean, unlike its tool sibling. The tool arm's `"unknown"` exists because a
 * FIFO-evicted cache entry can hide the tool NAME while the relation still applies; a region's
 * name is a constant, so the only thing that can be missing here is the region evidence itself -
 * and that is decided before this helper, at the `regionActive` lookup.
 *
 * `isStepProtected` is deliberately NOT mirrored from `regionListEligible`: the tool arm does not
 * consult step holds either, and a step hold is not body protection. Folding it in would report a
 * differently-caused exclusion under this column's name.
 */
function regionGrantMissing(
    active: ActiveAsyncRegion,
    regionKey: string,
    inputs: AdmissionInputs,
): boolean {
    if (inputs.allPromoted) return false
    if (inputs.regionGrants?.has(regionKey)) return false
    if (reRefinementGrantRequired(active, inputs)) return true
    return semanticToolInList(inputs.protectedTools, "task")
}

/**
 * §5.2's union, over the census's own units.
 *
 * Returns the units in the column. Deduplication is by unit identity: §5.2 says "union the
 * affected units across enabled operations so overlapping reaches do not double-count them", and
 * prune and distill genuinely overlap on an ordinary completed body (stub and replacement both
 * reach the result).
 */
export interface BodyProtectedMembership {
    /** Units decided to be in the column. */
    readonly units: ReadonlySet<Unit>
    /**
     * Units whose membership could not be DECIDED, kept apart from units decided to be out.
     *
     * The case that forces this distinction is a FIFO-evicted tool-cache entry
     * (`tool-cache.ts:88-101`, cap 1,000, and the address map is not cleared with it). The
     * protected-NAME relation needs the tool name, which lives in the evicted collection; a
     * `journal-body`'s re-refinement relation does not consult the name at all. So eviction
     * leaves one form's membership unknown and the other's fully decided, and a single
     * "not protected" answer would be right for one by luck and wrong for the other.
     *
     * 2.6 governs what a caller may do with this: "unknown overlay membership" invalidates the
     * aggregate, so a nonempty set here renders `partial`, never a total.
     */
    readonly unknown: ReadonlySet<Unit>
}

export function bodyProtectedUnits(
    units: readonly Unit[],
    inputs: AdmissionInputs,
): BodyProtectedMembership {
    const ops: MatrixOperation[] = []
    if (inputs.enabled.prune) ops.push("prune")
    if (inputs.enabled.distill) ops.push("extract-distill")

    const out = new Set<Unit>()
    const unknown = new Set<Unit>()
    if (ops.length === 0) return { units: out, unknown }

    for (const unit of units) {
        const { callId, regionKey, blockId } = unit.owner

        // --- blocks: prune only, block-prune grant relation (§5.2) -----------------
        if (unit.channel === "block-carrier") {
            if (blockId === undefined) continue
            if (!inputs.enabled.prune) continue
            // CP-ctx-067 Part A — no block relation is configured, so there is no grant to miss.
            if (!compressedBlocksProtected(inputs)) continue
            if (inputs.allPromoted) continue
            if (inputs.grants.has(blockGrantKeyOf(blockId))) continue
            out.add(unit)
            continue
        }

        // --- regions: the interior, never the retained envelope (§5.2) -------------
        if (unit.channel === "callback-region") {
            if (regionKey === undefined) continue
            // NOT WALKED vs WALKED-AND-EMPTY, on `CensusInput`'s own rule: supplying the input is
            // what marks a class walked, and omitting it means the class is undecided. Falling
            // through this arm on an absent map - as it did - is a REPORTED FALSEHOOD: the column
            // claims no region is protected at exactly the moment it holds no evidence to say so.
            // An undecided membership belongs in `unknown`, which renders `partial`, never a total.
            if (inputs.regionActive === undefined) {
                unknown.add(unit)
                continue
            }
            // Operability FIRST, through the region matrix - a bodyless region (withheld or the
            // reserved storage-only) and a pruned region's idempotent arm both contribute nothing,
            // whatever the grant store says. This is also where a WITHHELD region leaves the
            // column: overflow renders it bodyless, and a bodyless region has no live body to
            // protect, so it is out on form rather than on any protection judgement.
            const regionForm = inputs.regionActive.get(regionKey)
            if (!regionForm) continue
            const regionSupported = ops.some(
                (op) => classifyAsyncRegionOperation(regionForm, op).kind === "supported",
            )
            if (!regionSupported) continue
            if (regionGrantMissing(regionForm, regionKey, inputs)) out.add(unit)
            continue
        }
        if (unit.channel === "callback-envelope") continue

        // --- tool outputs: form, reach, then grant ---------------------------------
        if (callId === undefined) continue
        const active = inputs.active.get(callId)
        if (!active) continue

        // Form and reach FIRST: a unit that no supported operation reaches is out on the form
        // gate alone, and its grant relation is then irrelevant - including when undecidable.
        // Ordering it the other way would report an evicted edit/write input as unknown when
        // prune's full-part-removal is the only thing that could ever have reached it.
        let reached = false
        for (const op of ops) {
            const classification = classifyOperation(active, op)
            // ONLY `supported`. `idempotent` and `reject` contribute nothing (§5.2).
            if (classification.kind !== "supported") continue
            if (reaches(unit, classification.transform, active)) {
                reached = true
                break
            }
        }
        if (!reached) continue

        const grant = toolGrantMissing(active, callId, inputs)
        if (grant === "unknown") unknown.add(unit)
        else if (grant) out.add(unit)
    }

    return { units: out, unknown }
}

/**
 * Character total for the column, over the census's units.
 *
 * Chars rather than tokens for the same reason the census's other overlays use them: valuation is
 * §2.7's single declared counter applied once, at the surface, not per overlay.
 */
export interface BodyProtectedTotal {
    readonly chars: number
    /**
     * 2.6: "unknown overlay membership" invalidates the aggregate. A caller holding this true
     * renders the cell `partial` and never `chars`, because a total computed over a set whose
     * membership is undecided is not a smaller true total - it is a false one.
     */
    readonly membershipUnknown: boolean
}

export function bodyProtectedChars(
    units: readonly Unit[],
    inputs: AdmissionInputs,
): BodyProtectedTotal {
    const membership = bodyProtectedUnits(units, inputs)
    let chars = 0
    for (const unit of membership.units) chars += unit.text.length
    return { chars, membershipUnknown: membership.unknown.size > 0 }
}

/**
 * §5.2's omission rule, as a predicate the surface asks BEFORE rendering.
 *
 * "Body tools disabled / compress-only: the column is omitted entirely - its question is
 * inapplicable. It never renders a false zero." A zero and an omission are different claims, and
 * this is the one place that difference is decided.
 *
 * CP-ctx-067 Part A — THE SAME RULE, ONE MORE WAY FOR THE QUESTION NOT TO APPLY. The column counts
 * exactly three relations (`bodyProtectedUnits`): the body tool-name list, journal-body
 * re-refinement, and block prune. When none of them is configured, nothing can ever be
 * body-protected, so the column is omitted rather than showing zeros on every render — which is
 * what the shipped default (empty list, both keys off) now is. The inputs are narrowed to the
 * configuration so the prompt's `body-protection` flag (`hooks.ts`) asks this same function and
 * the legend cannot name a column that does not render.
 */
export function bodyProtectedColumnApplies(
    inputs: Pick<
        AdmissionInputs,
        "enabled" | "protectedTools" | "protectedDistilledOutputs" | "protectedCompressedBlocks"
    >,
): boolean {
    if (!(inputs.enabled.prune || inputs.enabled.distill)) return false
    return (
        inputs.protectedTools.length > 0 ||
        distilledOutputsProtected(inputs) ||
        (compressedBlocksProtected(inputs) && inputs.enabled.prune)
    )
}
import { configuredTool, semanticToolInList } from "../host/tool-binding"

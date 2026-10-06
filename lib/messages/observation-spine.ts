/**
 * CP-ctx-047 §4.4 — the OBSERVER CACHE: a thin identity-and-order spine of the latest completed
 * observation, retained so `icm-cmd enumerate` can browse a composition it cannot itself compute.
 *
 * WHY THIS EXISTS AT ALL. §4.3 fixes a query's membership and order "from the latest completed
 * observation", but no observation survived the transform: `buildTopologyBlock` built one as a
 * local and returned only the rendered string. `enumerate` runs OUT OF BAND — an IPC command
 * handler, like `icm-cmd promote` — where the only array available is the RAW one fetched from
 * storage, while the map measures the PRESENTED array. The two differ by omitted parents,
 * generated carriers and withheld bodies, so the handler cannot reconstruct what the map saw.
 * This is §3.6's finding one layer up: there, nothing stored a presented-ORDER coordinate; here,
 * nothing stored the composition that order indexes.
 *
 * Re-deriving it in the handler is explicitly foreclosed rather than merely awkward — §4.4: "a
 * mutated presentation is never recertified as raw."
 *
 * A SPINE, NOT A CORPUS. `Unit.text` is "a TRANSIENT EXTRACTION INPUT ... not a place to
 * accumulate a second corpus", and §4.3 requires that "a thin identity-and-order spine is
 * retained. No bodies are copied and no property replica is frozen." So this keeps identity,
 * order and VALUED MASS, and drops every unit's text at capture. Retaining `CensusComposition`
 * wholesale would hold a second copy of the conversation for as long as the session lives.
 *
 * WHAT IS DELIBERATELY *NOT* HERE, and why that is the design rather than an omission. §4.4 keeps
 * three things distinct — the observer cache, the query spine, and AUTHORITY. Protection, grants,
 * queue membership and tool names are authority or live state: they are read at page time from
 * `SessionState`, never frozen into this record. Freezing them is what would make a row promise
 * an eligibility that had since lapsed. Position is likewise live, from §3.6's
 * `presentationCoordinate` — which is why §4.3 can say a row's position "may move outside the band
 * originally selected" while its membership holds.
 *
 * THE TWO GATES ARE `valueCensus`'s, IN ITS ORDER, AND FOR ITS REASONS. A non-empty `incomplete`
 * withholds the numbers before any counting happens (§2.6 forbids totalling a visited prefix), and
 * only then does the counter decision apply. A counting failure withholds the number, not the
 * process. Diverging here would let `enumerate` publish figures the map itself refuses to show —
 * two surfaces over one observation disagreeing about whether it is knowable.
 */

import type { WithParts } from "../state"
import type { ActiveRepresentationTable } from "../state/types"
import { toolPartKey } from "../state/utils"
import {
    bodyOperabilityOf,
    regionBodyOperabilityOf,
    reRefinementGrantRequired,
    type BodyOperability,
    type ManagedContentProtection,
} from "./body-protected"
import type { ActiveAsyncRegion } from "./async-task-return"
import { isIcmGeneratedMessage } from "./utils"
import {
    CHANNEL_COLUMN,
    valueObservedUnit,
    emptyBaseColumns,
    isOverlayColumn,
    COUNTER_CAUSES,
    type BaseColumn,
    type CensusComposition,
    type CounterDecision,
    type UnitChannel,
} from "./context-observation"

export type SpineOccurrenceKind = "tool" | "region" | "block"

/**
 * One browsing member of a class view (§4.1: "one row identity per browsing member").
 *
 * The identity fields are the census owner's, unchanged. `enumerate` computes a tool occurrence's
 * displayed ref from `callId` under D-11's shared mint at PAGE time rather than storing one here:
 * §4.2 forbids minting into the admitted map for display, and a ref computed fresh from the
 * message's CallIDs cannot drift from what admission and promotion would compute.
 */
export interface SpineOccurrence {
    readonly kind: SpineOccurrenceKind
    readonly messageId: string
    readonly partId?: string
    readonly callId?: string
    readonly regionKey?: string
    readonly blockId?: number
    /**
     * Valued mass per channel, carrying only the channels this occurrence actually has. §4.1's row
     * shows "a 20K input beside a 10-token stub ... as both, not as one number", so the breakdown
     * has to survive capture — a single total could not be split back apart at render time.
     */
    readonly channels: Readonly<Partial<Record<UnitChannel, number>>>
    readonly total: number
    /** §2.4's overlay, per occurrence: mass whose CURRENT content is an ICM transformation of it. */
    readonly managed: number
    /**
     * The LLM-call step this tool part was issued at, for §5.3's `(step)` parenthetical.
     *
     * CAPTURED BECAUSE IT CANNOT BE DERIVED OUT OF BAND, and the §5.1 ruling needs it as a
     * POSITIVE fact. Step protection is applied upstream in `syncToolCache`: a step-held part hits
     * `continue` (`tool-cache.ts:48-50`) and never enters `toolParameters`, so `toolNameFor`
     * returns `undefined` for it — BYTE-IDENTICAL to a FIFO-evicted entry. The census meanwhile
     * walks the PRESENTED array, so the occurrence is fully present here. Deriving `protected:`
     * from the absent name would render one of those two as the other; the ruling (user,
     * 2026-09-10) is to derive from positive reasons and leave eviction as the residual.
     *
     * `enumerate` runs out of band with no message array, so the handler cannot walk a chronology
     * itself. This is §3.6's finding one layer further down: there, nothing stored a
     * presented-ORDER coordinate; the spine stored the composition that order indexes; and the
     * step the row's authority field needs is a third thing only the transform can see.
     *
     * LOOKED UP BY MESSAGE AND PART ID (CP-ctx-066 P6(a)). The transform's chronology is built
     * before `applyManagement` replaces every tool part with a new object, and the spine is
     * captured from the replaced array, so a lookup by part OBJECT missed every part: no
     * occurrence carried a step, and a held output rendered as an evicted address. Message and
     * part IDs survive the copies. A call ID that labels more than one presented tool part gets no
     * step, since the one occurrence it keys would describe only the first of them.
     *
     * FROZEN FACT, LIVE PREDICATE. The step a part was issued at is immutable history. Whether it
     * is HELD is `isStepProtected(state, config, step)` — evaluated live at page time against
     * `state.currentStep`, exactly as compress does it (`compress.ts:275,:300`). So a hold ages
     * out correctly as the session advances, and nothing about authority is frozen into the cache
     * (§4.4's third distinction).
     *
     * Absent on region and block occurrences, which have no tool part to age.
     */
    readonly step?: number
    /**
     * Does this occurrence's ACTIVE FORM require a journal-body re-refinement grant? (§5.2/§5.3)
     *
     * CAPTURED FOR THE SAME REASON `step` IS, and it is the same kind of fact. `enumerate` runs out
     * of band with no representation table — `materializeActiveTable` needs the raw array and the
     * authority graph, and §4.4 forecloses re-deriving a presentation the handler cannot recertify.
     * So the FORM travels and the GRANT does not: `reRefinementGrantRequired` answers a question
     * about what the transform observed, while `state.allPromoted`/`state.promotedCallIds` are read
     * live at page time. Freezing the grant instead is what §4.4 forbids, and it is what would let a
     * row promise an eligibility that had since lapsed.
     *
     * NOT `managed > 0`, which is the near-miss this field exists to avoid. `resultChannelManaged`
     * (`context-observation.ts:311-333`) also returns true for a `journal-prune` whose representation
     * is `ordinary-stub`, so `managed` is a strictly WIDER population than `journal-body` — and the
     * two relations diverge: a journal body needs a grant that releases it, while a pruned stub has
     * no live body for any grant to reach (`inject.ts:575`). Deriving protection from `managed`
     * would report a spent stub as promotable.
     *
     * Its answer comes from `body-protected.ts#reRefinementGrantRequired`, the ONE predicate §5.2's
     * column asks — never a local `kind === "journal-body"`. False on blocks: `utils.ts:567-569`
     * records that a block has no extract-distill reach to grant at all.
     */
    readonly reRefinementGrantRequired: boolean
    /**
     * Which BODY OPERATIONS apply to this occurrence's form at all (§5.2's conjunct 2).
     *
     * THE SECOND FROZEN FORM FACT, on exactly `reRefinementGrantRequired`'s pattern and for the
     * same out-of-band reason. That field answers *"does a grant bar this operation?"*; this one
     * answers the prior question *"is there an operation to bar?"* — and §5.3 line 679 and §4.3's
     * row-grammar row (line 487) both scope the row's silence to "every enabled operation **that
     * applies to its form**", so an arm that adds a body operation without asking this reports a
     * protection no grant and no lifted hold could ever convert into an available operation.
     *
     * PER OPERATION, NOT A SINGLE BIT, because `classifyOperation` diverges by operation for most
     * raw forms: `ordinary-error`, `question-completed`, `question-error`, `edit-*` and `write-*`
     * are prune-supported and extract-distill-rejected. Collapsing them would either suppress a
     * real prune protection or keep a false extract-distill one for any S list naming `question`,
     * `edit` or `write` (the shipped S default is empty since CP-ctx-067 Part A).
     *
     * Its answer comes from `body-protected.ts#bodyOperabilityOf` / `#regionBodyOperabilityOf` —
     * the module that owns §5.2's conjunct — never a local `classifyOperation` call here. Blocks
     * carry `{ distill: false, prune: true }`: `utils.ts:567-569` records that a block has no
     * extract-distill reach to grant at all, while block prune is a real operation.
     */
    readonly bodyOperable: BodyOperability
    /**
     * A region occurrence's PROMOTION-GRANT key — `regionGrantKey`'s domain, not this record's.
     *
     * TWO IDENTITIES, AND THEY NEVER COMPARE EQUAL. `regionKey` above is `asyncRegionKey`'s
     * "equality/supersession domain" (`types.ts:257`), which is what the census matches against
     * `managedRegionKeys` and `withheldRegionKeys`. The grant store keys a granted region by
     * `regionGrantKey`'s `region:<len>:...` form instead — so asking `promotedCallIds` with a
     * `regionKey` "misses every time while reading as a plain set lookup"
     * (`body-protected.ts:92-101`, which hit exactly this and had the adapter convert for it).
     *
     * CAPTURED RATHER THAN RECONSTRUCTED, for the same reason the overlay's is: `callbackVerdictsFrom`
     * is the only point downstream holding the region tag beside the census key, and `enumerate`
     * runs out of band with neither. Without it a region row could not decide whether a grant had
     * released its protection, and would have to overstate protection — telling an agent something
     * is unreachable when it is reachable, which is the wrong direction to be wrong in.
     *
     * Absent on tool and block occurrences, which carry their own grant identities.
     */
    readonly grantKey?: string
    /**
     * A region occurrence's CLASSIFIED REGION TAG — the `task_result` in `msg0042-task_result`.
     *
     * CAPTURED BECAUSE THE KEY IS WRITE-ONLY, which is a stronger reason than `grantKey`'s. A
     * region's ref is its message ref plus this tag (§4.1, §4.2 item 3), and `regionKey` already
     * contains the tag — but `asyncRegionKey` is `stableCanonicalJson([kind, parentMessageId,
     * partId, region])` and its docblock states the constraint outright: "nothing reads the key
     * back." Parsing it here would make a reader of an identity whose whole safety argument is
     * that it has none, and would silently couple the ref grammar to an encoding free to change.
     * `grantKey`'s length-prefixed form is equally unparsed, for the same reason.
     *
     * WITHOUT IT EVERY REGION ROW LOSES ITS ADDRESS, not merely its tidiness. §4.2 item 3 reserves
     * the descriptive `msgNNNN part N` / `no region ref (<cause>)` form for a classified region
     * with no positive host evidence; rendering every region that way would report absent evidence
     * that is in fact present — overstating unaddressability, which is the wrong direction to be
     * wrong in (the same asymmetry `grantKey` records one field up).
     *
     * SOURCED WHERE BOTH IDENTITIES EXIST. `callbackVerdictsFrom` is the only point downstream
     * holding the tag beside the census key, exactly as `grantKey` records — so the caller that
     * derives one derives the other, from the same three fields, in the same loop.
     *
     * Absent on tool and block occurrences, which have no region tag.
     */
    readonly regionTag?: string
    /** Presented ordinal of the owning message, fixed at capture — the default order's first key. */
    readonly messageOrdinal: number
    /** Opening part ordinal within that message — the default order's second key. */
    readonly partOrdinal: number
}

/** One row of the default (messages) view: the message's own composition, aggregated by class. */
export interface SpineMessage {
    readonly messageId: string
    readonly ordinal: number
    /**
     * The presented message's role, for §5.3's `(user message)` parenthetical.
     *
     * `protectedUserMessages` keeps raw tool outputs inside a user-role container out of the body
     * list and the body tools (`inject.ts:394-401`), and that hold is not promotion-releasable, so
     * §4.1 requires the row to name it. The predicate is the CONTAINER's role, which only the
     * presented array carries — the occurrence itself has no role of its own.
     */
    readonly role: string
    /**
     * CP-ctx-064 C2 — an ordinary host-stored user record with no served part.
     *
     * This is source structure, never inferred from valued mass or boundary authority. Generated
     * carriers stay false even when certification yields zero, while empty/all-ignored ordinary
     * user records are true. The complete spine retains both; only enumerate's default coarse view
     * decides whether to publish the row.
     */
    readonly storedOnlyUser: boolean
    /**
     * Every tool-part CallID in this message — D-11's uniqueness domain (§4.2), captured whole.
     *
     * NOT DERIVABLE FROM `occurrences`, and the difference is a real ref defect rather than a
     * tidiness point. The census mints a unit per tool part that HAS text, so a tool part
     * contributing none produces no occurrence. Deriving siblings from the occurrence list would
     * hand `mintCallIdFragment` a SUBSET of the message's CallIDs, and a subset is exactly what
     * D-11 retired: the old sites "each scoped uniqueness to their own working set … so the same
     * output's ref depended on which outputs its caller happened to be looking at"
     * (`ref-grammar.ts:248-253`). enumerate would then display a six-character ref where admission
     * displayed seven, and §10.2 requires that "admission, message-wide promotion and enumerate
     * agree on every displayed ref in a fixture message".
     *
     * Captured with the same rule as `toolCallIDsOf` (`inject.ts:309-315`): every part of type
     * `tool` carrying a `callID`, in part order.
     */
    readonly toolCallIds: readonly string[]
    /** Presented parts of EVERY kind (§4.1), not just those that produced units. */
    readonly partCount: number
    readonly columns: Readonly<Record<BaseColumn, number>>
    /** Occurrence counts a class view would list — the parenthesized figures on a messages row. */
    readonly toolCount: number
    readonly regionCount: number
    readonly blockCount: number
    readonly managed: number
    readonly total: number
}

export type ObservationSpine =
    | {
          readonly kind: "available"
          readonly transformGeneration: number
          /** Presented order — the same array §3.6's coordinate indexes, captured in one transform. */
          readonly messageIds: readonly string[]
          readonly occurrences: readonly SpineOccurrence[]
          readonly messages: readonly SpineMessage[]
      }
    | {
          readonly kind: "unavailable"
          readonly transformGeneration: number
          readonly cause: string
      }

/** Stable grouping key. Distinct prefixes keep a block id and a callId from ever colliding. */
function occurrenceKeyOf(
    owner: { callId?: string; regionKey?: string; blockId?: number },
): string | null {
    if (owner.callId !== undefined) return `t:${owner.callId}`
    if (owner.regionKey !== undefined) return `r:${owner.regionKey}`
    if (owner.blockId !== undefined) return `b:${owner.blockId}`
    return null
}

function kindOf(owner: { callId?: string; regionKey?: string; blockId?: number }): SpineOccurrenceKind {
    if (owner.callId !== undefined) return "tool"
    if (owner.regionKey !== undefined) return "region"
    return "block"
}

interface OccurrenceAccumulator {
    kind: SpineOccurrenceKind
    messageId: string
    partId?: string
    callId?: string
    regionKey?: string
    blockId?: number
    channels: Partial<Record<UnitChannel, number>>
    total: number
    managed: number
    step?: number
    reRefinementGrantRequired: boolean
    bodyOperable: BodyOperability
    grantKey?: string
    regionTag?: string
    messageOrdinal: number
    partOrdinal: number
}

/**
 * Capture the spine of one completed census.
 *
 * Called from the same walk that renders the topology block, never a second one: a separate walk
 * would be a second source of truth for the same observation, and the two would diverge exactly
 * when something interesting happened.
 */
export function buildObservationSpine(input: {
    transformGeneration: number
    presented: readonly WithParts[]
    census: CensusComposition
    decision: CounterDecision
    /**
     * Tool-output FORMS — the same table the census valued and `AdmissionInputs.active` judges.
     *
     * REQUIRED, unlike every optional input below, and the asymmetry is deliberate. The others
     * carry a real known-nothing: an absent chronology suppresses a `(step)` parenthetical, an
     * absent region map means no region evidence. An absent form table has no such reading — it
     * would silently answer `reRefinementGrantRequired: false` for every occurrence, which is
     * precisely the false-eligibility statement this field was added to retire. Requiring it makes
     * that omission unwritable rather than merely discouraged; every caller already holds the table,
     * because the census it passes in was built from it.
     */
    activeTable: ActiveRepresentationTable
    /**
     * Region FORMS, keyed by `asyncRegionKey` — the same map `AdmissionInputs.regionActive` judges.
     *
     * Optional, because its absence is a genuine state: host storage could not be read, so no
     * region's form is known.
     *
     * WHAT ABSENCE ACTUALLY DOES, stated plainly because an earlier version of this comment claimed
     * the opposite. Absent leaves every region `reRefinementGrantRequired: false`, so
     * `regionAuthority` emits no `protected:` field — and `system.md:17` tells the agent that a row
     * with no such field IS eligible. That is an affirmative eligibility claim, not a decline, and
     * it is NOT the disposition §5.2 takes: the column routes an undecided region into `unknown`
     * and renders `partial`, which the row grammar has no channel for. Do not read these two as
     * parity; the row collapses *undecidable* into *decided-eligible*.
     *
     * THIS IS AN ACCEPTED DEFAULT, NOT A DESIGN (user ruling, 2026-09-15): *"don't report anything
     * then … just let it fail and the failure surface what the actual issue/problem is."* No
     * tri-state, no row token, no third state — a corner that cannot be shown to occur gets the
     * default and no machinery. If it ever does occur, the body tool's own rejection is the
     * intended surface: `distill.ts:275` and `prune-shared.ts:598` refuse an ungranted
     * `journal-body` region through `regionAuthorityReject`, and an unresolvable one through the
     * `regionAbsenceReject` family — visible, agent-legible refusals, not silence.
     *
     * REACHABILITY, ESTABLISHED RATHER THAN ASSUMED. The optionality is not vestigial: the sole
     * production path is a `client.session.messages` throw (`hooks.ts:2207-2226`) while a
     * management phase is open with a body tool enabled and a region candidate present, which
     * leaves this input `undefined` at `:2256-2274` while the callback verdicts still reach the
     * spine. But it has never been observed — its `Async region list evidence unavailable` warning
     * has ZERO occurrences across 6,369 debug log files spanning 2026-06-11..2026-09-16 (control:
     * 105 WARN lines in that corpus, including `hooks:`-component warns, so the channel is live;
     * bounded to debug-enabled sessions, since `logger.ts:200` gates writes on that flag). An
     * occurrence here is therefore a defect to diagnose, not a state to render.
     *
     * A configuration with `task` in `tools.settings.protectedTools` masks the direction: the name
     * arm still protects such a region. Since CP-ctx-067 Part A the shipped list is empty, so the
     * default exposes it rather than masking it.
     */
    regionActive?: ReadonlyMap<string, ActiveAsyncRegion>
    /**
     * `toolStepsByPartKey(chronology)` — the ONE absolute chronology's per-tool steps, passed in
     * rather than recomputed here.
     *
     * `state/utils.ts:39` states the constraint as a prohibition: two independent walks that
     * merely LOOK alike satisfy it today "and diverge the moment one gains a filter — and the
     * divergence would be silent, surfacing only as content protected for the wrong number of
     * steps." Replicating the `[step-start, tool]` rule inline would be exactly such a walk, so
     * the caller supplies the steps its one walk already assigned.
     *
     * KEYED BY MESSAGE AND PART ID, never by part object (CP-ctx-066 P6(a)). The caller's walk runs
     * before `applyManagement` replaces every tool part in the array this spine is captured from,
     * so an object key misses every part. Message and part IDs survive those copies. A call ID
     * that labels more than one presented tool part gets no step: occurrences are keyed by call
     * ID, so such parts fold into one occurrence whose step would describe only the first of them.
     *
     * Optional, and its absence is a known-nothing rather than a known-zero: an occurrence simply
     * carries no `step`, and the row then cannot claim a step hold. That is the safe direction —
     * it suppresses a `(step)` parenthetical rather than asserting a false one.
     */
    toolStepByPart?: ReadonlyMap<string, number>
    /**
     * `regionKey` → `regionGrantKey`, built by the caller that holds both encodings.
     *
     * See `SpineOccurrence.grantKey`. Absent leaves region occurrences without a grant key, which
     * makes a grant UNDECIDABLE rather than absent — the row must then say so rather than claim a
     * protection it cannot establish.
     */
    regionGrantKeys?: ReadonlyMap<string, string>
    /**
     * `regionKey` → the classified region tag, built by the caller in the same loop as
     * `regionGrantKeys`. See `SpineOccurrence.regionTag`.
     *
     * Absent leaves region occurrences without a tag, which costs them their ref and nothing else:
     * the row falls back to §4.2 item 3's descriptive form rather than inventing an address.
     */
    regionTags?: ReadonlyMap<string, string>
    /**
     * CP-ctx-067 Part A — the managed-content protection configuration, REQUIRED for the same
     * reason `activeTable` is: `reRefinementGrantRequired` now asks it, and an omitted value would
     * silently answer "not protected" for every journal body. The spine freezes the relation's
     * ANSWER per occurrence, so the configuration must reach it here; config is init-only, so a
     * frozen answer cannot go stale against it within a process.
     */
    protection: ManagedContentProtection
}): ObservationSpine {
    const {
        transformGeneration,
        presented,
        census,
        decision,
        activeTable,
        regionActive,
        toolStepByPart,
        regionGrantKeys,
        regionTags,
        protection,
    } = input

    // Gate 1 — an unbounded gap. No counter identity makes an incomplete walk countable.
    if (census.incomplete.length > 0) {
        return {
            kind: "unavailable",
            transformGeneration,
            cause: `census walk incomplete: ${census.incomplete.join(", ")}`,
        }
    }
    // Gate 2 — no usable counter.
    if (decision.kind === "unavailable") {
        return { kind: "unavailable", transformGeneration, cause: decision.cause }
    }

    const messageIds = presented.map((m) => m.info.id)
    const ordinalById = new Map<string, number>()
    const partOrdinalById = new Map<string, Map<string, number>>()
    const partCountById = new Map<string, number>()
    const roleById = new Map<string, string>()
    const storedOnlyUserById = new Map<string, boolean>()
    const toolCallIdsById = new Map<string, string[]>()
    // CP-ctx-066 P6(a) — how many presented tool parts carry each call ID. Occurrences are keyed by
    // call ID, so parts sharing one fold into a single occurrence whose step would describe only
    // the first of them; such an occurrence carries no step. `SpineOccurrence.step` documents why a
    // step has to be carried at all.
    const toolPartsByCallId = new Map<string, number>()
    presented.forEach((message, ordinal) => {
        const id = message.info.id
        ordinalById.set(id, ordinal)
        const role = String((message.info as { role?: unknown }).role ?? "")
        roleById.set(id, role)
        const parts =
            (
                message as {
                    parts?: readonly {
                        id?: string
                        type?: string
                        callID?: string
                        ignored?: boolean
                    }[]
                }
            ).parts ?? []
        partCountById.set(id, parts.length)
        storedOnlyUserById.set(
            id,
            role === "user" &&
                !isIcmGeneratedMessage(message) &&
                !parts.some((part) => !part.ignored),
        )
        const byPart = new Map<string, number>()
        const callIds: string[] = []
        parts.forEach((part, index) => {
            if (part?.id !== undefined) byPart.set(part.id, index)
            // `toolCallIDsOf`'s rule verbatim (`inject.ts:309-315`) — EVERY tool part carrying a
            // callID, whether or not it went on to produce a unit. See `SpineMessage.toolCallIds`.
            if (part?.type === "tool" && part.callID) {
                callIds.push(part.callID)
                toolPartsByCallId.set(part.callID, (toolPartsByCallId.get(part.callID) ?? 0) + 1)
            }
        })
        partOrdinalById.set(id, byPart)
        toolCallIdsById.set(id, callIds)
    })

    const occurrences = new Map<string, OccurrenceAccumulator>()
    const perMessage = new Map<
        string,
        { columns: Record<BaseColumn, number>; managed: number; tools: Set<string>; regions: Set<string>; blocks: Set<number> }
    >()
    const messageBucket = (id: string) => {
        let bucket = perMessage.get(id)
        if (!bucket) {
            bucket = {
                columns: emptyBaseColumns(),
                managed: 0,
                tools: new Set<string>(),
                regions: new Set<string>(),
                blocks: new Set<number>(),
            }
            perMessage.set(id, bucket)
        }
        return bucket
    }

    try {
        for (const unit of census.units) {
            const value = valueObservedUnit(unit, decision)
            const column = CHANNEL_COLUMN[unit.channel]
            const owner = unit.owner
            const bucket = messageBucket(owner.messageId)
            bucket.columns[column] += value
            // §2.4's overlay excludes prose, exactly as `valueCensus` does: prose carries no
            // occurrence to attribute a transformation to.
            if (unit.managed && isOverlayColumn(column)) bucket.managed += value

            const key = occurrenceKeyOf(owner)
            if (key === null) continue

            if (owner.callId !== undefined) bucket.tools.add(owner.callId)
            else if (owner.regionKey !== undefined) bucket.regions.add(owner.regionKey)
            else if (owner.blockId !== undefined) bucket.blocks.add(owner.blockId)

            let acc = occurrences.get(key)
            if (!acc) {
                const partOrdinal =
                    (owner.partId !== undefined
                        ? partOrdinalById.get(owner.messageId)?.get(owner.partId)
                        : undefined) ?? Number.MAX_SAFE_INTEGER
                acc = {
                    kind: kindOf(owner),
                    messageId: owner.messageId,
                    partId: owner.partId,
                    callId: owner.callId,
                    regionKey: owner.regionKey,
                    blockId: owner.blockId,
                    channels: {},
                    total: 0,
                    managed: 0,
                    // CP-ctx-066 P6(a) — by message and part ID, which survive `applyManagement`'s
                    // copies, and only for a call ID that labels exactly one presented tool part.
                    step:
                        owner.callId !== undefined &&
                        owner.partId !== undefined &&
                        toolPartsByCallId.get(owner.callId) === 1
                            ? toolStepByPart?.get(toolPartKey(owner.messageId, owner.partId))
                            : undefined,
                    // ONE PREDICATE, asked here per occurrence class against the same two tables
                    // §5.2's column judges. A block is false by construction rather than by
                    // lookup: it has no extract-distill reach to grant (`utils.ts:567-569`).
                    reRefinementGrantRequired:
                        owner.callId !== undefined
                            ? reRefinementGrantRequired(activeTable.get(owner.callId), protection)
                            : owner.regionKey !== undefined
                              ? reRefinementGrantRequired(regionActive?.get(owner.regionKey), protection)
                              : false,
                    // §5.2's conjunct 2, per class and per operation, from the module that owns it.
                    //
                    // THE BLOCK VALUE IS STRUCTURAL COMPLETENESS ONLY — NOTHING READS IT. A block is
                    // not a form question: `utils.ts:567-569` records that a block has no
                    // extract-distill reach at all, while block prune is a real operation, so the
                    // pair below is the truthful value. But `blockAuthority` computes the block-prune
                    // grant directly and never consults `occ.bodyOperable`, and an audit mutation
                    // flipping this literal to `{true,true}` killed **0 of 4,003 tests**. It is
                    // stated rather than looked up, and kept so the field is total across all three
                    // occurrence classes — not because any consumer depends on it. Anything that
                    // starts reading it must pin it first.
                    bodyOperable:
                        owner.callId !== undefined
                            ? bodyOperabilityOf(activeTable.get(owner.callId))
                            : owner.regionKey !== undefined
                              ? regionBodyOperabilityOf(regionActive?.get(owner.regionKey))
                              : { distill: false, prune: true },
                    grantKey:
                        owner.regionKey !== undefined
                            ? regionGrantKeys?.get(owner.regionKey)
                            : undefined,
                    regionTag:
                        owner.regionKey !== undefined
                            ? regionTags?.get(owner.regionKey)
                            : undefined,
                    messageOrdinal: ordinalById.get(owner.messageId) ?? Number.MAX_SAFE_INTEGER,
                    partOrdinal,
                }
                occurrences.set(key, acc)
            }
            acc.channels[unit.channel] = (acc.channels[unit.channel] ?? 0) + value
            acc.total += value
            if (unit.managed) acc.managed += value
        }
    } catch {
        // Audit C2's pinned contract, shared deliberately: one unit's count failure withholds the
        // whole numeric observation rather than publishing a smaller aggregate the map would
        // refuse to show. If that decision is ever reversed, both surfaces move together.
        return { kind: "unavailable", transformGeneration, cause: COUNTER_CAUSES.countFailed }
    }

    const messages: SpineMessage[] = messageIds.map((id, ordinal) => {
        const bucket = perMessage.get(id)
        const columns = bucket?.columns ?? emptyBaseColumns()
        return {
            messageId: id,
            ordinal,
            role: roleById.get(id) ?? "",
            storedOnlyUser: storedOnlyUserById.get(id) ?? false,
            toolCallIds: toolCallIdsById.get(id) ?? [],
            partCount: partCountById.get(id) ?? 0,
            columns,
            toolCount: bucket?.tools.size ?? 0,
            regionCount: bucket?.regions.size ?? 0,
            blockCount: bucket?.blocks.size ?? 0,
            managed: bucket?.managed ?? 0,
            // CP-ctx-065 §7.4 — `notices` is a base column too, so a notice message's total keeps
            // the text it always had when it was counted under `user`.
            total:
                columns.user +
                columns.notices +
                columns.assistant +
                columns.reasoning +
                columns.tools +
                columns.regions +
                columns.blocks,
        }
    })

    return {
        kind: "available",
        transformGeneration,
        messageIds,
        occurrences: [...occurrences.values()].map((acc) => ({
            kind: acc.kind,
            messageId: acc.messageId,
            partId: acc.partId,
            callId: acc.callId,
            regionKey: acc.regionKey,
            blockId: acc.blockId,
            channels: acc.channels,
            total: acc.total,
            managed: acc.managed,
            step: acc.step,
            reRefinementGrantRequired: acc.reRefinementGrantRequired,
            bodyOperable: acc.bodyOperable,
            grantKey: acc.grantKey,
            regionTag: acc.regionTag,
            messageOrdinal: acc.messageOrdinal,
            partOrdinal: acc.partOrdinal,
        })),
        messages,
    }
}

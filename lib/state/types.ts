import { Message, Part, ToolPart } from "@opencode-ai/sdk/v2"
// Type-only, therefore erased — `context-count.ts` imports this module back, and a
// type-only edge carries no runtime cycle.
import type { ContextCountUpdateWithBasis } from "./context-count"
import type { OutputAuthorityCandidateGraph } from "./output-authority-candidate-graph"
import type { CompactThreshold } from "../compact-threshold"
import type { RequestContext } from "../request-context"
import type { AccumulationZeroing } from "./accumulation-zeroing"
// CP-040 §3.5.2 — the SAME type-only back-edge, for the same reason. The async-region domain is
// single-homed in `messages/async-task-return.ts`, which imports this module for `CommitBoundary`
// and `AuthoredMutationKey`; naming its stores here would close a runtime cycle if the import
// carried values. It carries none, so the edge is erased at compile.
import type {
    AsyncRegionJournal,
    AsyncRegionKey,
    AsyncRegionListMap,
    AsyncRegionRevision,
    AsyncRegionTarget,
    AsyncRegionTargetEvidence,
    AsyncRegionTargetEvidenceStore,
} from "../messages/async-task-return"

export interface WithParts {
    info: Message
    parts: Part[]
    /** Raw v2 producer facts; process-local, not another transcript store. */
    host?: import("../host/v2/source").V2Source
}

export type ToolStatus = "pending" | "running" | "completed" | "error"

export type ManagementMode = "cyclic" | "optimize" | "compact" | "auto"

export type ContextUsageProvenance = "measured" | "derived" | null

/** Exact request identity that produced the process-local model-limit cache. */
export interface ModelLimitIdentity {
    providerId: string
    modelId: string
}

/** Tuple-bound current-request observation. API identity is metadata, not ordinary authority. */
export interface RequestModelObservation extends ModelLimitIdentity {
    apiModelId: string | null
}

/** Provider reading whose count/estimate currently authorizes ordinary local accounting. */
export interface OrdinaryReadingIdentity extends ModelLimitIdentity {
    apiModelId: string | null
}

export type OrdinaryEpochRelation = "same" | "refinement" | "transition" | "unestablished"

/** Enrollment pins numeric policy; H4 may replace only the current mode and its source. */
export interface EnrolledContextAwarenessPolicy {
    readonly configuredMode: ManagementMode
    readonly modeSource: "agentOverride" | "legacyAgentMode" | "modelMode" | "global"
    readonly thresholds: Readonly<{
        advisory: number
        managementPhase: number
        critical: number
    }>
    readonly accumulationInterval: Readonly<{
        cyclic: number
        optimize: number
        compact: number
    }>
    readonly compactThreshold?: CompactThreshold
    /** Global fallback when an agent's reserve is invalid for the serving model's capacity. */
    readonly inheritedCompactThreshold?: CompactThreshold
}

export type PhaseReason =
    | "capacity-threshold"
    | "optimization-checkpoint"
    | "in-session-reset"
    | "overflow"
    | null

export interface ToolParameterEntry {
    tool: string
    parameters: any
    status?: ToolStatus
    error?: string
    /** Step number (LLM API call count) when this tool was cached. */
    step: number
    tokenCount?: number
    /**
     * CP-ctx-058 A4 — the two identities that make `tokenCount` valid.
     *
     * `tokenBasisId` is the counter descriptor that produced the amount; `tokenFormId` is the
     * presented form it was counted over. Either changing invalidates and recounts, because each
     * alone leaves the other's staleness undetected: a basis change without a form change is
     * EP-10's relabelled Claude-2 amount, and a form change without a basis change is an amount
     * describing bytes the request no longer carries.
     *
     * PROCESS-ONLY, like `tokenCount` itself. These are cache validity, not persisted semantics —
     * the tool cache is rebuilt from host messages on every restore, so nothing here is written to
     * a sidecar and §5.5's "no sidecar-version increment is forced" is undisturbed.
     *
     * Present exactly when `tokenCount` is. A withheld amount clears all three together, so a
     * later matching basis can never "reuse" a hole as though it were a count.
     */
    tokenBasisId?: string
    tokenFormId?: string
}

export interface SessionStats {
    manageTokenCounter: number
    totalManageTokens: number
    /** Currency of the numeric totals. Absent means a pre-CP-053 sidecar. */
    counterEpoch?: string
    /** Additive per-epoch totals. Old readers ignore this and see modern numeric keys as zero. */
    epochTotals?: Record<string, { manageTokenCounter: number; totalManageTokens: number }>
}

export interface CompressSummary {
    blockId: number
    anchorMessageId: string
    summary: string
}

export interface MessageIdState {
    byRawId: Map<string, string>
    byRef: Map<string, string>
    nextRef: number
}

export type ManageOriginSource = "prune" | "extract-distill" | "sweep"

export interface ManageOrigin {
    source: ManageOriginSource
    originMessageId: string
}

/**
 * The live management record stores that survive under v7 — BOTH of them async-region stores.
 *
 * What is NOT here is the point of this note. The v4/v6 tool-output members — `revisions`,
 * `toolIds`, `origins`, `extractDistillReplacements` — were RETIRED: `state.outputAuthority`'s
 * graph is the sole render authority for tool outputs, and the fields those stores wrote to no
 * longer exist on `SessionState`. A docblock describing `revisions` as "the v4 authority" and
 * promising the flat stores would "become DERIVED CACHES" of it outlived every field it named and
 * is deleted rather than rewritten, because there is no member left for it to document.
 */
export interface Manage {
    /**
     * CP-040 §3.5.2 — the SIBLING journal, beside `revisions` and deliberately not inside it.
     *
     * A shared journal would have to widen its key domain to admit a CallID-less member, which
     * is precisely what "CP-038's tool-output types remain unchanged in meaning" forbids. Two
     * stores, one promotion grant: the authority is shared, the representation domains are not.
     *
     * PERSISTED AT v6 (corrected 2026-08-27; this said "NOT PERSISTED AT v5"). Lane B4 landed
     * the durable graph, so `PERSISTED_VERSION` is 6 and this store survives a restart: it is
     * validated on decode (shape, canonical-key recompute, and journal→evidence referential
     * integrity) and reconciled against fresh raw bytes on resume, where a target whose source
     * is gone is DROPPED and one whose witness disagrees is QUARANTINED. The former caveat's
     * hazard — a restart silently resurrecting a body the agent removed — is what that
     * persistence closes. Its ordering requirement was honoured: B4 landed before B5c opened
     * `compileQueue`'s region arm.
     */
    regionRevisions: AsyncRegionJournal
    /**
     * CP-040 §3.5.1 — durable target identity plus the integrity evidence a stored revision is
     * checked against, re-derived from fresh raw bytes at commit and compared on apply, resume,
     * and fork. Separate from the journal because a target can be evidenced without yet being
     * revised, and because a mismatch quarantines the REGION rather than any one revision.
     *
     * Persisted at v6 alongside `regionRevisions` above, under the same decode validation and
     * the same resume reconciliation. (This previously read "carries the same v5-persistence
     * caveat"; that caveat retired when lane B4 landed the durable graph.)
     */
    regionEvidence: AsyncRegionTargetEvidenceStore
}

export type StagedManagementTool = "prune" | "extract-distill" | "compress"

export interface StagedOperationBase {
    /** Queue order, monotonic within a management-phase staging queue. */
    seq: number
    tool: StagedManagementTool
    /** Signed net context change planned by this operation; savings are positive. */
    plannedDelta: number
    /** Manage-origin records captured at queue time, keyed by affected callID. */
    origins: Map<string, ManageOrigin>
    /** Ordinary delta currency captured centrally by stageOperation. */
    counterEpoch: string
    /**
     * §2.14 authored position, captured at stage time from authoritative raw part order.
     *
     * OPTIONAL on the staged intent (Strain-1 ruling, 2026-08-23): capture can legitimately
     * fail closed when `resolveAuthoredKey` sees an absent authoring message or when the
     * applicable identifier-aware or name-only scan has 0/≥2 candidates (§4.2 CB-3).
     * `compileQueue` requires the key only when an intent is counted and record-producing,
     * before it constructs any draft. A subsumed intent may remain keyless because it contributes
     * no independent effect or record. Every draft that reaches bind therefore carries the key
     * §4.7 sorts by and CJ-1 uses as replay position and identity.
     */
    authoredKey?: AuthoredMutationKey
}

export interface StagedPruneOperation extends StagedOperationBase {
    tool: "prune"
    /** Target call IDs. Editable by last-write-wins supersession. */
    callIDs: string[]
    targetDeltas?: Readonly<Record<string, number>>
    /** Gross components for the application guard; targetDeltas retains nominal net relief. */
    targetMasses?: Readonly<Record<string, { ordinary: number; framing: number; added: number }>>
}

/** A block a `prune bN` removes, with the raw message that positions it. */
export interface PrunedBlockTarget {
    blockId: number
    /** The block's own `anchorMessageId` — its position in raw order. See below for why. */
    anchorMessageId: string
    tokens?: number
}

/**
 * CP-033 §4.5 — `prune bN`: the BLOCK-domain prune, under the same `tool: "prune"`.
 *
 * WHY IT SHARES `tool` WITH ITS SIBLING rather than taking a token of its own. `tool` is
 * agent-facing wherever it is read: `icm-cmd queue-clear prune` filters on it,
 * `formatGroupedExecutionLines` groups on it, and the plan's `displaySummaries` interpolate it
 * verbatim. A fourth token would have to be mapped back to "prune" at every one of those, which
 * mints an agent-facing noun this CP never approved and creates a set of sites one of which
 * would eventually be missed — leaving `icm-cmd queue-clear prune` silently not clearing a
 * queued prune. The agent staged a prune; every surface must say prune.
 *
 * WHY THE DISCRIMINANT IS THE PAYLOAD'S PRESENCE rather than a literal tag on both variants.
 * A shared tag is the tidier shape and costs 62 existing construction sites, none of them this
 * CP's subject — the Wave-2 signal exactly. Presence discriminates just as totally: neither
 * variant is assignable to the other, so `op.tool === "prune"` narrows to the pair and every
 * unqualified `op.callIDs` becomes a COMPILE ERROR. That is the enumeration, and it is what
 * this shape is for — one of the 12 sites it surfaced (`compileQueue`'s output-revision branch)
 * would otherwise have drafted nothing at all for a block prune and dropped the removal on the
 * floor, with a green suite and an agent told the operation was queued. `isBlockPrune` is the
 * single home for the test.
 *
 * WHY IT CARRIES ANCHORS and not bare IDs. Two accounting splits place an operation in the
 * conversation by its targets' raw message indexes — `isPreAnchorOperation` (the ordinary
 * pre/post-anchor split) and `isAtOrBeforeReading` (the overflow pre/post-reading split). A
 * block is not a raw message, so with IDs alone both would find nothing and fall to their
 * `false` branch: post-anchor and post-reading. That direction is CONSERVATIVE and would be
 * defensible, but it is also systematically WRONG — a block sits where old history was and is
 * therefore nearly always pre-anchor. The anchor is the block's position, it is in hand at
 * stage time, and a block is immutable once created and its ID never reused, so this copy
 * cannot drift from its immutable creating record. Application also rechecks current reach.
 */
export interface StagedBlockPruneOperation extends StagedOperationBase {
    tool: "prune"
    /** One entry per block removed. Non-empty and deduplicated by `normalizeDraft`. */
    blocks: PrunedBlockTarget[]
}

/**
 * CP-040 §3.5.2 — the async-region occurrence a staged body operation targets.
 *
 * KEYED ON DURABLE IDENTITY, NEVER THE RENDERED LABEL. `regionKey` is minted by
 * `asyncRegionKey` and nowhere else; the three component fields are carried beside it because
 * two consumers need them without decoding a key: `targetPositions` positions the
 * operation by `parentMessageId`, and the region journal a later lane writes is keyed by the
 * whole target. `ref` is the compound ref the agent typed and is DISPLAY ONLY — a session-local
 * label that is re-derived on resume and rebuilt wholesale by a fork (§3.3), so no equality,
 * dedup, or supersession may key on it.
 *
 * BEFORE/AFTER ARE PER TARGET, and that is a deliberate departure from the tool-output prune's
 * shape rather than an inconsistency. A multi-ID `StagedPruneOperation` carries ONE aggregate
 * `plannedDelta`, and partial supersession reduces `callIDs` while copying that aggregate
 * unchanged — a known live accounting defect (`staged-queue.ts` `removeSupersededTarget`;
 * grounding §3.2). Carrying the pair per target means a region operation's totals are DERIVED
 * from its surviving members, so partial supersession cannot leave them stale. This does not
 * fix the incumbent defect for tool outputs, which is out of CP-040's scope; it declines to
 * inherit it.
 *
 * `afterTokens` IS NOT ZERO, which is the whole reason the pair is carried at all. A tool-output
 * prune removes the body and `afterTokensOf` returns 0; a region prune is ENVELOPE-PRESERVING
 * (§4.5) — the `<task id=… state=…>` line, both body tags, `</task>`, and the stub all survive —
 * so the complete canonical part still costs tokens after the operation. A region valued with
 * the tool-output rule would over-report its own savings.
 */
export interface StagedRegionTarget {
    /** `asyncRegionKey(target)`. The equality/supersession domain. Minted at exactly one site. */
    regionKey: string
    /** Durable raw `msg_…` of the CALLBACK message — never the source Task's message. */
    parentMessageId: string
    /** Durable raw `prt_…` of the classified callback part. */
    partId: string
    /** The exposed region tag — `task_result` or `task_error`. */
    region: string
    /** The rendered compound ref (`msg0042-task_result`). Display only; never an identity. */
    ref: string
    /** Complete canonical part tokens before this operation. */
    beforeTokens: number
    /** Complete canonical part tokens after it. Non-zero — the envelope survives (§4.5). */
    afterTokens: number
}

/**
 * CP-040 §3.5.2 — `prune msgNNNN-task_result`: the async-region prune, under the same
 * `tool: "prune"` as its two siblings.
 *
 * SHARES `tool` FOR CP-033's REASON, WHICH IS UNCHANGED BY A THIRD MEMBER. `tool` is
 * agent-facing wherever it is read — `icm-cmd queue-clear prune` filters on it,
 * `formatGroupedExecutionLines` groups on it, `displaySummaries` interpolate it verbatim. The
 * agent staged a prune; every surface must say prune.
 *
 * PRESENCE-DISCRIMINATED for the reason `StagedBlockPruneOperation`'s docblock gives, and it
 * earns its keep the same way: `StagedPruneOperation` carries no `regions`, so it is assignable
 * to neither sibling, and every unqualified `op.callIDs` under `op.tool === "prune"` becomes a
 * COMPILE ERROR. That error list IS the enumeration of what this lane must dispose of — the
 * mechanism that caught `compileQueue`'s silently-dropped block removal.
 */
export interface StagedRegionPruneOperation extends StagedOperationBase {
    tool: "prune"
    /** One entry per region pruned. Non-empty and deduplicated by `normalizeDraft`. */
    regions: StagedRegionTarget[]
}

export interface StagedExtractDistillOperation extends StagedOperationBase {
    tool: "extract-distill"
    callID: string
    replacementText: string
    originalTokens: number
    replacementTokens: number
}

/**
 * CP-040 §3.5.2 — `extract-distill` on an async-callback region.
 *
 * ONE region per operation, mirroring `StagedExtractDistillOperation`'s one `callID`: the tool
 * stages one record per target, and `replacementText` belongs to exactly one of them.
 *
 * Presence-discriminated on `region`. The sibling carries `callID` and no `region`; this carries
 * `region` and no `callID`, so neither is assignable to the other and `op.callID` under
 * `op.tool === "extract-distill"` is a compile error until the site says which it holds.
 *
 * `replacementText` IS THE REGION'S NEW INTERIOR, not the new part text. The complete canonical
 * part is `prefix + replacementText + suffix`, composed by the materializer at apply — the
 * staged record never carries a rendered envelope, because the prefix/suffix are re-derived from
 * fresh raw evidence on every transform (§3.5.1) and a stored copy would be a second authority
 * for bytes the host owns.
 */
export interface StagedRegionExtractDistillOperation extends StagedOperationBase {
    tool: "extract-distill"
    region: StagedRegionTarget
    replacementText: string
}

export interface StagedCompressOperation extends StagedOperationBase {
    tool: "compress"
    anchorMessageId: string
    /** Expanded summary body; block header/footer are built at execution after blockId allocation. */
    expandedSummary: string
    consumedBlockIds: number[]
    manageableToolIds: string[]
    manageableMessageIds: string[]
    preserveCallIds: string[]
    /**
     * CP-ctx-061 §3.4 — the ref the AGENT submitted for each distinct resolved preserve CallID,
     * in first-submitted order. PROCESS-LOCAL DIAGNOSTIC LABELS AND NOTHING ELSE.
     *
     * Never used to resolve identity, authorize an operation, derive topology, calculate an
     * effect, persist a record, or fork state — a later stale-target error consults it only so it
     * can name the address the agent actually typed instead of a raw CallID. It dies with the
     * phase-local queue and appears in no durable or fork state.
     *
     * OPTIONAL, and that is NOT the pattern `outputAuthorityEvidence` below forbids. That field
     * DECIDES POLICY, so an implicit empty default would be the silent policy default it exists
     * to close; this one changes only how an already-identified CallID is NAMED, and its absence
     * selects an explicit truthful CallID fallback rather than a different disposition.
     * Production compress always populates it (empty when no compound ref was preserved);
     * hand-built and historical fixtures may omit it.
     */
    preserveRefLabels?: Array<{ ref: string; callID: string }>
    /**
     * CP-ctx-054 Addendum 1 Rev3, Lane 3 (integration review correction, item A) — REQUIRED
     * transient evidence consumed by compile-time candidate derivation instead of re-deriving
     * classification facts. Never persisted, never read by the live v6
     * `compressDraftFor`/`ExactCompressCommitRecord` route.
     *
     * REQUIRED, not optional, and deliberately so: an optional field with an implicit "no
     * evidence" default is exactly the silent-policy-default this correction exists to close
     * (mirrors why `resolvePreserveParents` forbids an empty-parent sentinel — absence of a
     * real answer must never read as a real, empty answer). Every hand-built
     * `StagedCompressOperation` test fixture must now say explicitly `{messagePreserveIds: [],
     * externalBases: []}` when it has none, rather than the type silently supplying that
     * meaning for it.
     */
    outputAuthorityEvidence: StagedCompressOutputAuthorityEvidence
    newSummaryTokens: number
    liveRemoved: number | null
    /** CP065: priced ordinary/reasoning/framing removal, in the staged epoch. */
    removedComponents?: import("../accounting/removal-guard").RemovalComponents
    removedByMessage?: ReadonlyMap<string, import("../accounting/removal-guard").RemovalComponents>
    /** CP-ctx-067 B4: signed stage-only sibling estimate. Never application input.
     * Optional for older/test-created queue entries; production staging always supplies it. */
    siblingEstimate?: number
    /**
     * CP-037 B-1 — was `protectedUserMessages` in force when this operation was staged?
     *
     * This records the guard REGIME, never the guarded property. C-4's current-turn refusal
     * runs at stage time, but "which message is currently being executed" can CHANGE between
     * staging and application: OpenCode revert cleanup can remove the then-current message
     * without invoking compaction, and an attachment-only all-synthetic submission is skipped
     * by `getLastUserMessage`, so an earlier promoted message becomes current by ICM's own
     * proxy. A stage-time evaluation cannot satisfy a property that must hold at apply time.
     *
     * So the property is re-evaluated freshly against the apply-time snapshot in
     * `deriveEffectiveOps`, called from `prepareStagedQueue` — the one seam both the explicit
     * and overflow application paths reach. (B-1 first did this in `computeQueueApplication`,
     * which reaches only the flat candidate; B-1F moved it upstream so the exclusion also
     * reaches the exact compression record replay treats as authority, and
     * `computeQueueApplication` now performs no exclusion at all.) Only the regime rides on the
     * operation. That is sound because
     * ICM config is init-only — `protectedUserMessages` cannot change within a session — so
     * capturing it here is equivalent to reading it at application, and it avoids threading
     * config through a seam that 40 call sites reach.
     *
     * Scoped rather than unconditional for A-7's reason: under `protectedUserMessages: false`
     * C-4 deliberately did not fire and the operation may legitimately cover the then-current
     * turn, so revalidating there would re-break T-10.
     */
    guardCurrentTurn: boolean
    /**
     * CP-033 §4.7 — the evidence that lets the identity-only guard re-run at APPLY time.
     *
     * §4.7 requires the guard at bind, *"which is authoritative"*, and the stage-time half alone
     * is not enough. The deferral this replaces argued that degeneration needs the BLOCK SET to
     * change, which the staged-overlap check already prevents. That is false, and the route runs
     * through another CP: **CP-037's apply-time current-turn exclusion can strip a compress's
     * raw-message relief while leaving the block anchor and the block set untouched**
     * (`deriveEffectiveOps`). A compress that legitimately staged — one carried block PLUS real
     * conversation to consolidate — then degenerates into exactly the identity-only re-wrap
     * §4.7 forbids: it would allocate a successor ID and consume the predecessor's identity
     * while removing nothing.
     *
     * Neither CP could see this alone. CP-033 §4.7 reasons about the block set; CP-037 reasons
     * about user-message protection; the interaction is that one CP's exclusion falsifies the
     * other CP's precondition. Recorded here and at `deriveEffectiveOps`, the two places a
     * reader of either CP will meet it.
     *
     * Carried as EVIDENCE rather than recomputed at apply because it cannot be recovered there:
     * `expandedSummary` already has its placeholders injected, so whether the author wrote
     * anything beyond the marker is unrecoverable after staging.
     *
     * OPTIONAL, and absence means "no evidence recorded" — the guard then does not fire, which
     * is the incumbent behavior and the conservative direction. Same DD-5 rung as
     * `measureMessageTokens`: claim nothing rather than claim wrong. The production path in
     * `compress.ts` always supplies it.
     */
    semanticGuard?: {
        /** Blocks in range (`requiredBlockIds`). */
        inRangeBlockCount: number
        /** Of those, how many are CARRIED as `(bN)` rather than replaced. */
        carriedBlockCount: number
        replacedAny: boolean
        /** Anchors of every in-range block — raw relief is `manageableMessageIds` minus these. */
        inRangeBlockAnchors: string[]
        /** True when the authored summary is nothing but placeholders. */
        authoredBodyEmpty: boolean
    }
}

export type StagedOperation =
    | StagedPruneOperation
    | StagedBlockPruneOperation
    | StagedRegionPruneOperation
    | StagedExtractDistillOperation
    | StagedRegionExtractDistillOperation
    | StagedCompressOperation

type StripStageOwnedFields<T> = T extends StagedOperation
    ? Omit<T, "seq" | "counterEpoch">
    : never

export type StagedOperationDraft = StripStageOwnedFields<StagedOperation>

/**
 * Sticky post-management baseline for honest cross-turn context accounting
 * (CP-ICM-sticky-baseline-accounting). Armed when a management op writes its post-op
 * estimate; records the management-step assistant message as a provenance ANCHOR (id +
 * time.created only — NEVER its tokens, which are the pre-reduction count). The
 * discriminator HOLDs the estimate while the backward token scan resurfaces the anchor
 * message or anything older (provably stale), and RELEASEs — adopting the raw reading,
 * higher OR lower (R1) — once a strictly-post-anchor reading appears.
 */
export interface PostManagementBaseline {
    active: boolean
    /** The tool's post-op estimate (corrected count, e.g. 771,257). NOT a scanned value. */
    baselineCount: number
    /** Display % paired with baselineCount (getDisplayCeiling convention). */
    baselineUsagePct: number
    /** id of the management-step assistant (Identifier.ascending — monotonic). */
    anchorMessageId: string
    /** Its time.created — primary recency discriminator (§2.2) + growth filter (§2.3). */
    anchorCreatedAt: number
    /** CP-ICM-reasoning-token-overflow-accounting (§2.3): the exact reasoning (R_prev) absent
     *  from the baseline's SOURCE reading, captured at arm from state.overflowReasoningCarry.
     *  Provenance-carried so a HOLD can restore R_prev + the anchor's own R_anchor (which the
     *  sticky-baseline growth math structurally cannot recover). Persisted with the baseline. */
    overflowReasoningCarry: number
    /** OPTIONAL telemetry: raw mgmt-step tokens seen while holding; never a discriminator. */
    staleRefDebug?: number
    /** A scoped guard correction is not new accumulated work at provider release. */
    /** Process-local correction/degradation debt. Closed pre-CP065 v7 readers refuse a new
     * persisted key; restart preserves the held amount but loses this mark until a reading. */
    removalGuard?: import("../accounting/removal-guard").RemovalGuardHold
}

export type OverflowRecoveryTier = "rerun-safe" | "caution" | "storage-only"

export type OverflowOutcome = "full-success" | "partial-success" | "prevention-failed"

export interface OverflowWithheldEntry {
    tool: string
    tier: OverflowRecoveryTier
    estimatedTokens: number
}

/**
 * CP-040 §4.7 (DR-7, lane B7) — the sibling of `OverflowWithheldEntry` for an async-callback
 * region. It carries no `tool` and no `tier`, and both omissions are determinations rather than
 * oversights.
 *
 * NO `tool`: the logical tool is `task` by construction — a classified callback is the return of
 * a Task call — so storing it would be a second place for one fact to disagree with itself.
 * `excludedTools:["task"]` is still honoured, at the candidate gate, against that same constant.
 *
 * NO `tier`: DR-7 fixes every region candidate at `storage-only` (`task` ∈ `STORAGE_ONLY_TOOLS`),
 * so this class has exactly ONE tier and a stored field could only ever hold that value. The
 * callID sibling needs the field because its three tiers pick three different notice templates;
 * a region has one template.
 *
 * WHAT IT DOES CARRY IS THE RECOVERY LOCATOR, and every field is load-bearing in the notice
 * DR-7 mandates: the AUTHORITATIVE exact-body source is the parent callback (parent session +
 * MessageID + PartID), while `childSessionId` is transcript provenance only — source does not
 * guarantee the background error string exists as child-session text. Storing them at the
 * withholding is what lets the notice be rebuilt byte-identically on later steps without
 * re-classifying.
 */
export interface OverflowWithheldRegionEntry {
    parentSessionId: string
    parentMessageId: string
    partId: string
    /** `task_result` or `task_error` — selects line 2's completed/failed wording. */
    region: string
    childSessionId: string
    estimatedTokens: number
}

export interface OverflowProjectionSnapshot {
    projectedTokens: number
    /** Deprecated pre-trigger/recovery-split target. Optional for old persisted/in-memory snapshots. */
    deliveryTarget?: number
    triggerThreshold?: number
    recoveryTarget?: number
    effectiveBoundary: number
    withheldTokens: number
    withheldCount: number
    eligibleCount: number
    withholdingCapped: boolean
    headroomAfter: number
    outcome: OverflowOutcome
}

/** CP-ctx-067 B3: this step's current-context figure, NOT a new projection base.
 * Process-local; nothing here enters the closed saved-state codec. */
export interface NextRequestEstimate {
    count: number
    /** The projection's arithmetic identity, not the ordinary epoch's. */
    currency: string
    /** Without proof of E/P agreement a staging result must withhold its after amount. */
    requiresPValuation: boolean
    imageMediaTokens: number
}

export interface OverflowWarning {
    kind: "prevention-failed"
    message: string
}

export interface ContextAwareness {
    /** Reasoning-EXCLUSIVE authoritative base (D = input+output+cache.read+cache.write). Pairs
     *  with overflowReasoningCarry (CP-ICM-reasoning-token-overflow-accounting): the overflow
     *  projection base is lastTokenCount + overflowReasoningCarry. Accounting and accumulation
     *  keep this stored count; CP-ctx-067 B3 selects a separate current-context figure for display
     *  and injection-time capacity decisions. */
    lastTokenCount: number | null
    /** Source of lastTokenCount: provider usage (`measured`) or ICM representation arithmetic
     *  (`derived`). null exactly when lastTokenCount is null. */
    lastTokenCountProvenance: ContextUsageProvenance
    lastUsagePct: number | null
    /** CP-ICM-reasoning-token-overflow-accounting (§2.1/§2.3): EXACTLY the reasoning (R) absent
     *  from lastTokenCount — no more, no less. Consumed ONLY by the overflow projection (added as
     *  its own component). Normal regime: R for the current reading. Post-overflow-writeback
     *  transient: 0 (the written count already includes reasoning — §2.4). */
    overflowReasoningCarry: number
    activated: boolean
    criticalActive: boolean
    managementPhaseActive: boolean
    advisoryShown: boolean
    managementPhaseShown: boolean
    criticalShown: boolean
    usableCapacity: number | null
    managementCycleCount: number
    lastManagementTimestamp: number | null
    /** Sticky post-management baseline (CP-ICM-sticky-baseline-accounting). null when no
     *  management op is currently being tracked across the turn boundary. */
    postManagementBaseline: PostManagementBaseline | null
    /**
     * §9.4 F2-FIRST-PROJECTION — the identity of a provider reading this session INHERITED
     * rather than earned, and which is therefore not a valid growth anchor for the view this
     * session will actually send.
     *
     * Armed by the reduced-carry fork: dropping compression makes strictly MORE content
     * render, while the copied prefix still carries a tokenized assistant whose usage was
     * measured against the COMPRESSED source view. The scan adopts that reading as a clean
     * `measured` total and anchors growth AT it, so restored source — which precedes it —
     * renders uncounted. Measured: projection 4,030 against 40,001 tokens of restored source
     * alone, overflow silent.
     *
     * THE GOVERNING DISTINCTION, because it is easy to get backwards: the inherited reading
     * IS usable as a same-currency BASE — it is an honest measured total of what the provider
     * last saw — and is NOT usable as a GROWTH ANCHOR for this changed view. So this does not
     * select PA-3's conservative-unknown branch, which would suppress the reading entirely,
     * leave `lastTokenCount` unset and produce no projection at all. It widens growth to the
     * full current view while keeping the reading as the base.
     *
     * KEYED ON ORDER, NOT ON IDENTITY OR A TRANSFORM COUNT. Both weaker keys have now failed
     * in production-reachable ways, and the progression is worth keeping:
     *
     *   - A transform count says "something happened". A provider rejection, a cancellation,
     *     or a `prevention-failed` event with nothing recoverable all leave the inherited
     *     reading current, so the correction was discarded exactly when a retry needed it.
     *   - Message IDENTITY says "the newest reading is a different message". That is not an
     *     ordering relation. Host revert cleanup deletes messages newest-first, so removing
     *     the recorded reading can expose an OLDER inherited one: identity differs, nothing
     *     measured the uncompressed view, and the correction retired on a BACKWARDS
     *     transition.
     *
     * So the marker is a CUTOFF INSTANT: any tokenized assistant created at or before it is
     * inherited, and only one created strictly after it is evidence this session earned a
     * reading against its own view. Ties and missing timestamps count as NOT newer, which
     * keeps the correction armed — the safe direction.
     *
     * WHY NOT A LIVE COMPLETION EVENT, which would be the ideal anchor: ICM has none. Its
     * transform hook fires at request ASSEMBLY, before the usage it would need to observe
     * exists; `step-finish` is only ever read back out of the message array; and the generic
     * `event` hook is subscribed for exactly one thing, `session.deleted`.
     * `lastTokenCountProvenance` is not the discriminator either — it is set to `"measured"`
     * from READING the array (`sync.ts`, clean-total path), so a forked target's first
     * transform marks it measured off the INHERITED reading. Order is the strongest fact
     * actually available.
     *
     * THERE IS NO CROSS-TIMELINE COMPARISON TO AVOID: a fork copies this number VERBATIM, and
     * that is safe because a fork preserves `time.created` — opencode's copy loop spreads
     * `...msg.info` and overrides only sessionID/id/parentID. The instants a descendant compares
     * against are the very instants its ancestor recorded, so this is one clock, not two, and
     * the marker needs no ID remapping to say so.
     *
     * RE-DERIVING A DESCENDANT CUTOFF from the target's own prefix was the earlier answer, and
     * PERMANENCE retired it. It had to read cutoff PRESENCE as "this source is currently armed",
     * which holds only while the cutoff is DELETED on first evidence. Once the cutoff outlives
     * the correction it records, a source standing down on an earned reading forks into a
     * descendant re-armed AT that reading — reclassifying the one honest reading in the prefix
     * as inherited. Verbatim carry keeps the inherited/earned boundary exactly where the source
     * put it and lets the stateless predicate answer for whatever prefix the fork kept.
     *
     * SCOPED TO THE FORK ON PURPOSE — do not generalize this to restore. An ordinary restart's
     * reading was denominated against its own view and needs no correction, so arming on every
     * restore would tax every session for a defect only the reduced carry creates.
     */
    inheritedReadingCutoff?: number
}

/**
 * CP-ctx-047 §3.6 — THE one presented-order coordinate: where each message sits in the
 * transcript the model actually receives.
 *
 * It exists because two surfaces render `pos ~N%` from two different arrays. The list-candidate
 * render runs inside the transform and sees the PRESENTED array; `icm-cmd promote` runs out of
 * band over the IPC-fetched RAW array, and the two differ by omitted parents, generated carriers
 * and withheld bodies. Deriving the ordinal from whichever array a caller happened to hold
 * reported a different number under the same label: after compression a raw index OVERSTATES an
 * item's percentile, placing it nearer the newest messages than it is.
 *
 * `transformGeneration` is the identity of the transform that captured this order, and comparing
 * it is the WHOLE invalidation rule (`currentPresentationCoordinate`). It is deliberately not a
 * rule about which mutations move positions: appends leave earlier indices alone while management
 * shifts them, and any policy reasoning from that breaks the first time an operation is added.
 * Identity comparison is invariant to all of it.
 *
 * `total` is carried rather than read back from `indexById.size` so a duplicate message ID cannot
 * silently move the denominator.
 */
export interface PresentationCoordinate {
    /** `SessionState.transformGeneration` as it stood when this order was captured. */
    transformGeneration: number
    /** Raw message ID to its index in the presented array. */
    indexById: Map<string, number>
    /** Presented array length — the denominator's source, independent of `indexById`. */
    total: number
}

export interface SessionState {
    /** C-28: Core's population plus raw seq lookup; absent on the retained v1 path. */
    icmPopulation?: { boundary: number; skipped: ReadonlySet<number>; seqByMessageId: ReadonlyMap<string, number> }
    /** CP-ctx-067 B1: raw-view request selector, captured before request rendering removes users.
     * Process-local, re-derived on every transform and never serialized. */
    replayedRequestModel: import("../messages/replayed-reasoning").ReplayedRequestModel | null
    /** Immutable, initialized process capability; never persisted or inherited by a fork. */
    ordinaryCounters: import("../accounting/ordinary-body-counter").OrdinaryCounterRegistry
    /**
     * CP-ctx-058 §5.3 step 6 / EP-D-ii — RETAINED SCALAR PROVENANCE, and the successor to the
     * `ordinaryCounterpart` witness L6b retired.
     *
     * §5.5 retires `ordinaryCounterpart` and replaces it with "the sole-writer basis/origin
     * invariant" — this is that field. The twin answered "what would the OLD counter have said?";
     * this answers "what produced the value that is actually here?", which is the question a
     * successor step needs and the one a numeric twin never could.
     *
     * ⚠ THE LIFETIME IS THE POINT, and it is why this is NOT on `overflowBoundEffects`. That record
     * is EP-D-i, reset per transform (`hooks.ts`'s three replacement sites), so it structurally
     * cannot carry O-origin across the step boundary — and §5.3 step 6 requires exactly that:
     * "derived successors carry that degradation until an independently valid reading/baseline
     * replaces the value, NOT merely until the next log line." Two lifetimes, two homes; merging
     * them is the error audit F4 caught.
     *
     * Process-only, like its neighbour: never persisted, migrated or forked. That is asserted by
     * test against `persistence.ts`'s field-by-field allowlist with `ordinaryCounterEpoch` as the
     * positive control, rather than claimed here.
     *
     * `null` exactly when `lastTokenCount` is null — the sole writer keeps the two in step.
     */
    contextCountBasis: ContextCountBasis | null
    /** CP-ctx-067 B3: current-step projection less its two injection allowances. */
    nextRequestEstimate: NextRequestEstimate | null
    sessionId: string | null
    isSubAgent: boolean
    /** Cached agent name from chat.message hook — used for enablement checks */
    agentName: string | undefined
    /** Cached selected model ID from chat.message — used by legacy enrollment-mode fallbacks. */
    modelId: string | undefined
    /** H4 input for THIS preparation; never persisted, refreshed even when the host passes {}. */
    requestContext: RequestContext
    manage: Manage
    /** The sole canonical compression/output history. No flat output authority exists. */
    outputAuthority: OutputAuthorityCandidateGraph
    /**
     * WRITE-ONLY queue-result scratch retained for the preparation compatibility interface.
     * It can be empty or stale after restore/render and is never persisted or read as current
     * authority. Public addresses, estimates and preparation derive a fresh certifying graph
     * snapshot; allocation uses durable record identities and the high-water, never this array.
     */
    compressSummaries: CompressSummary[]
    /**
     * §2.15's sibling append-only compression journal. Together with `manage.revisions` it
     * forms the one management-commit history that undoes atomically per commit (CJ-3).
     */
    /**
     * CJ-2 block-ID high-water. Allocation is `nextCompressBlockId++` in authored order —
     * NEVER `max(active)+1`, which reuses an ID after undo. Validated integer in
     * `[1, Number.MAX_SAFE_INTEGER]`.
     */
    /** CJ-8 legacy floor: seeded once from version-scoped v3 flat input, then durable authority. */
    stats: SessionStats
    toolParameters: Map<string, ToolParameterEntry>
    toolIdList: string[]
    /** Compound ref → callID mapping. Frozen at management phase entry, cleared on exit. */
    manageableIdMap: Map<string, string>
    /** True when manageableIdMap has been frozen for the current management phase.
     *  Distinguishes "not yet built" from "built and legitimately empty." */
    manageableIdMapFrozen: boolean
    /** CP-ctx-047 §3.6 — the presented order captured by the most recent transform to reach
     *  injection, or `null` when none has. Process-local and NEVER persisted (§9 row 14): a
     *  restored session has no presented array yet, and manufacturing one is exactly the silent
     *  substitution §3.6 forbids. Distinguishes "no transform has captured one" (null) from
     *  "captured by a superseded transform" (generation mismatch); both disclose, neither
     *  substitutes.
     *
     *  CLEARED where the presented array's MEANING is destroyed: session init, whole-state reset
     *  for a new session, and compaction retirement. Deliberately NOT cleared at the two
     *  phase-scoped homes that clear `manageableIdMap` (`exitManagementPhase`, `icm-cmd reset`):
     *  a phase transition does not reorder the transcript, so a clear there would invent
     *  unavailability for a coordinate that is still true, and the generation gate already covers
     *  every case such a clear could. */
    presentationCoordinate: PresentationCoordinate | null
    /** CP-ctx-047 §3.6 — transform identity, advanced once at the TOP of every transform that has
     *  a session, before any work that can abort. The gap between that bump and the capture just
     *  before injection is precisely "a transform ran but produced no presented order", so a
     *  coordinate left from an earlier transform fails `currentPresentationCoordinate` and
     *  discloses rather than reporting a superseded ordinal. Process-local; on whole-state reset
     *  it ADVANCES rather than resetting to 0, for the reason `planGeneration` does — reusing a
     *  generation a stale record might still carry is the one thing an identity must never do. */
    transformGeneration: number
    /** CP-ctx-047 §4.4 — the OBSERVER CACHE: the composition spine of the most recent transform to
     *  render a topology, or `null` when none has. Process-local and NEVER persisted, for §3.6's
     *  reason one layer up: a restored session has no presented array, and manufacturing a
     *  composition for one is the same silent substitution §4.2 forbids for refs.
     *
     *  Captured beside `presentationCoordinate` and carrying the SAME `transformGeneration`,
     *  because the two are one lifecycle object in halves — the order, and what that order
     *  indexes. `enumerate` joins both or reports unavailable.
     *
     *  CLEARED at the same three sites as `presentationCoordinate`, reached by asking the same
     *  question rather than by mirroring its set: where the presented array's MEANING is destroyed
     *  — session init, whole-state reset for a new session, and compaction retirement.
     *  Deliberately NOT cleared at the two phase-scoped homes that clear `manageableIdMap`
     *  (`exitManagementPhase`, `icm-cmd reset`): a phase transition does not recompose the
     *  transcript, so a clear there would invent unavailability for a composition that is still
     *  true. A prior-phase CURSOR is a different question, and §4.3 answers it with the scope's own
     *  phase epoch rather than by destroying the observation that scope reads. */
    observationSpine: import("../messages/observation-spine").ObservationSpine | null
    /** CP-040 §4.2 — region ref → promoted async region. The sibling enumeration `manageableIdMap`
     *  cannot hold, because a region has no callID. Appended by `icm-cmd promote`, never at entry:
     *  a region's eligibility only ever ARRIVES mid-phase, so it is structurally delta-only.
     *  Process-local; cleared wherever `manageableIdMap` is. */
    asyncRegionListMap: AsyncRegionListMap
    /** Extract-distill replacements (callID → distillation text) re-applied each transform by
     *  apply-management.ts. PERSISTED (DD-2/B1): a reconstruction overlay so a restart re-applies the
     *  distillation instead of downgrading the item to the removal stub — NOT a retrieval store. */
    /** Ordered management-operation queue. Process-local / phase-local; NOT persisted. */
    stagedOps: StagedOperation[]
    /**
     * §6.1's stored compile result for the current staged queue. Process-local per QF-3
     * (the queue is already lost on restart, so a persisted plan could only be stale).
     *
     * The `{valid:true, empty:true}` variant is the RESTING/CLOSED state, not an absence:
     * CQ-10 makes it the value stored after ANY queue mutation whose resulting intent set
     * is empty, so no consumer can read stale effects from a closed phase.
     */
    composedPlan: QueueCompileResult
    /**
     * TRUE plan identity (§5.3, G-03) — advanced on every store of `composedPlan`.
     *
     * Distinct from `managementActivityGeneration`, and the distinction is the whole point:
     * §5.3 states the two "advance on different events, are consumed by different code, and
     * neither substitutes for the other". This one counts PLAN revisions — stage, supersede,
     * scoped clear, rest — and exists so a bound candidate can name the plan revision it was
     * computed from. `managementActivityGeneration` counts phase-lifecycle ACTIVITY and is
     * consumed by terminal-signal evidence; it advances on promote, which changes no plan.
     *
     * Process-local per QF-3: the queue it identifies does not survive restart, so a
     * persisted plan generation could only ever describe a plan that no longer exists.
     */
    planGeneration: number
    /** Prune + extract-distill target callIDs already staged. Process-local / phase-local;
     *  NOT persisted. Compress range members are deliberately excluded. */
    stagedPrimaryTargets: Set<string>
    /** Execute-tool completion latch consumed by phase-exit evaluation. Process-local /
     *  phase-local; NOT persisted. */
    executeCompletedPendingExit: boolean
    messageRefs: MessageIdState
    lastManagementSucceeded: boolean
    lastStepHadManagementTool: boolean
    stepsSinceManagement: number
    cooldownPending: boolean
    /** ID of last user message seen — for turn boundary detection */
    lastUserMessageId: string | null
    /** Phase-local generation advanced by effective management activity. NOT persisted/forked. */
    managementActivityGeneration: number
    /**
     * CP-ctx-047 §4.3 — APPLICATION identity: advanced once per queue INSTALL, and nowhere else.
     *
     * WHY NEITHER NEIGHBOUR COULD SERVE. §4.3's first restart row requires applied management —
     * explicit execute OR autonomous overflow — to restart a retained `enumerate` scope, and every
     * existing signal answers a different question. `managementActivityGeneration` advances on
     * STAGING and on promote (it "counts phase-lifecycle ACTIVITY"), so keying on it would restart
     * a scope because the agent queued something, contradicting §10.3 control 3's pinned "staged is
     * not unusable". `planGeneration` counts plan revisions, and §5.3 says outright that "neither
     * substitutes for the other". `postManagementBaseline` is armed by `execute-management` only —
     * grounding §3.2 records that overflow application "deliberately does not" arm it — so it
     * misses exactly the path §4.3 names. And the composition cannot be re-derived either: a prune
     * leaves a STUB whose occurrence still resolves, so a scope member survives its own pruning.
     *
     * HOMED ON `installStagedQueue`, THE ONE POINT BOTH PATHS SHARE — `execute.ts:371` and
     * overflow's `hooks.ts:460`. Deliberately NOT `applyStagedQueue`, which reads like the natural
     * home and is a no-journal wrapper with NO production caller (`staged-queue.ts:986`): a counter
     * there would never fire, repeating `postManagementBaseline`'s omission in a form that looks
     * more correct. Deliberately not `prepareStagedQueue` either, which advances on the ATTEMPT
     * (CP-042 obligation 1) and would count an attempt whose every operation was dropped.
     *
     * MONOTONIC AND NEVER CLEARED, which is the whole of its lifecycle. A scope compares the value
     * it opened against to the current one, so any clear would either invent an application that
     * never happened or let a reset value collide with a stored one. Phase exit, `icm-cmd reset`
     * and compaction all leave it alone: none of them applies a queue, and each is separately a
     * named restart case in its own right.
     *
     * Process-local (QF-3), like the spine and the staged queue it describes: a browsing restart
     * has no meaning across a restart that discards the scopes anyway, so nothing persists.
     */
    queueApplicationGeneration: number
    /** Generation stamped onto the current terminal-assistant boundary signal. */
    turnBoundaryGeneration: number | null
    /** Grade carried by the boundary signal: true = voluntary (V), false = indeterminate (I). */
    turnBoundaryVoluntary: boolean
    /** Observable failed management/truncation left a meaningful retry opportunity this turn. */
    turnHasUnresolvedManagementRetry: boolean
    /** Session-local duplicate-observation guard for the latest non-summary assistant. */
    lastObservedTerminalAssistantId: string | null
    /** Transient generation-bound terminal signal consumed by phase-exit evaluation/disposition. */
    turnBoundaryExit: boolean
    lastCompaction: number
    /** Step count (LLM API calls). Set by countSteps(). */
    currentStep: number
    variant: string | undefined
    modelContextLimit: number | undefined
    /** Cached model input ceiling (`model.limit.input`) when the provider reports one
     *  (codex/GPT-5.x: the real overflow window, < context). undefined for models with no
     *  input cap (Anthropic/Google today). Display denominator via getDisplayCeiling()
     *  (CP-ICM-displaypct-input-ceiling) — matches the TUI's `limit.input || limit.context`. */
    modelInputLimit: number | undefined
    /** Exact request tuple that produced modelContextLimit/modelInputLimit/usableCapacity.
     *  Process-local only: enrollment identity remains in modelId and is never overwritten. */
    modelLimitsFor: RequestModelObservation | null
    /** Latest accepted provider reading/local-estimate identity. Process-local reconstruction. */
    ordinaryReadingIdentity: OrdinaryReadingIdentity | null
    /** Forward chat.params evidence for explicit processor-owned message IDs. null = conflict. */
    ordinaryRequestObservations: Map<string, RequestModelObservation | null>
    /**
     * CP-ctx-058 L10d - the FIRST provider reading's established identity, memoised.
     *
     * THE STORE ABOVE CANNOT ANSWER THIS QUESTION. It is a 32-entry FIFO
     * (`MAX_ORDINARY_REQUEST_OBSERVATIONS`) whose eviction deletes the OLDEST key, and every other
     * consumer keys it on the current or owning request, for which a recent window is exactly
     * right. `firstReadingSharesBasis` is the sole consumer asking about the session's FIRST
     * message - the one key guaranteed to be evicted first - so from the 33rd distinct assistant
     * message onward it found nothing and the `fixed` tier was withheld permanently. Its only
     * other evidence source leans the same way: `acceptedReadingBinding` is installed from
     * `selectProviderReading`, which walks BACKWARDS and names the NEWEST reading.
     *
     * A message's identity never changes, so the fact belongs in a single slot rather than in a
     * recency cache. Keyed by message id: if the first reading changes (compaction, deletion),
     * this stops matching and the live evidence path answers again.
     *
     * PROCESS-ONLY, and deliberately not persisted - like `countedProfileIds` above. It is
     * reconstructed evidence about a live process's readings, and `restoreFromPersistence` clears
     * it with the observations it stands in for, so the cold-resume limitation documented at
     * `context-observation.ts` is preserved exactly rather than quietly widened.
     *
     * CP-ctx-058 L10e - WRITTEN BY ONE PRODUCER, `createReadingProvenanceHandler`, on the first
     * record the store holds since it was last emptied; retracted there if that message's retries
     * later disagree. `firstReadingSharesBasis` only READS it. L10d filled it at that consumer,
     * which is management- or checkpoint-gated and therefore first runs after the record it needed
     * was already evicted in 56.4% of the production sessions that render topology at all.
     *
     * CLEARED WITH THE STORE IT STANDS IN FOR, at all three sites that empty it - the
     * whole-session reset and the resume in `state.ts`, and compaction in `state/utils.ts`.
     * (v1's `session-delete.ts`, removed from the 3.x line, cleared the store and then dropped the
     * whole state object, so it needed no clear of its own.) The message-id key makes a stale slot inert rather
     * than wrong, but inertness is a SECOND line, and it rests on a claim about host behaviour
     * ICM does not control: a slot whose store was deliberately emptied has no evidence left to
     * stand in for, so it goes with it and the inference is never needed.
     */
    firstReadingIdentityMemo: {
        readonly messageId: string
        readonly identity: RequestModelObservation
    } | null
    /**
     * CP-ctx-058 L4 fixes 2 (R3) — profiles THIS session has actually counted with.
     *
     * The first-use disclosure asserts that a basis is doing *this session's* arithmetic, so the
     * evidence for it must be per-session. It was previously a process-global set, which meant one
     * session counting with o200k made an otherwise identical zero-count session announce.
     *
     * PROCESS-ONLY, and deliberately not persisted: it is evidence about a live session's work,
     * and a restored session has not yet counted anything. Distinct from the notice LEDGER, which
     * stays process-wide because coalescing is cross-session by definition.
     */
    countedProfileIds: Set<string>
    /**
     * CP-ctx-058 L5a fixes 3 — PROJECTION use, kept separate from ordinary use above.
     *
     * The overflow projection's basis is disclosed too (an overflow-only session has no ordinary
     * path to disclose on its behalf), but it is a DIFFERENT claim: "ICM counted your context for
     * transport safety" is not "ICM counted your context for management". Sharing one set made
     * them indistinguishable exactly where they diverge — a GPT class-proxy route resolves the
     * same `o200kBaseLiteral` for both jobs, so a projection-only mark satisfied the ordinary gate
     * and the notice named the wrong job.
     */
    countedProjectionBasisIds: Set<string>
    /** The one accepted reading; persisted atomically with ordinaryCounterEpoch. */
    acceptedReadingBinding: AcceptedReadingBinding | null
    /** Durable ordinary-accounting currency; null until a usable reading establishes it. */
    ordinaryCounterEpoch: string | null
    contextAwareness: ContextAwareness
    // === ICM v2.0 State Fields ===
    /** True during assessment checkpoint (mutually exclusive with managementPhaseActive) */
    assessmentCheckpointActive: boolean
    /** Monotonic counter of checkpoints delivered (session lifetime, survives compaction) */
    checkpointEpoch: number
    /** Limits init-management CLI to once per accumulation interval */
    initManagementUsedThisEpoch: boolean
    /**
     * §4.12 QF-3 — the ONE persisted branch control. Records the invoker boundary of the
     * `init-management` command that set the latch above, plus the latch value it replaced,
     * so QF-4 can restore it exactly if cleanup later removes that command. `null` whenever
     * no init-management is outstanding. Lifecycle: `lib/state/init-control.ts` (DD-40).
     */
    initControlRecord: InitControlRecord | null
    /** Steps since assessment checkpoint started; closes at assessmentStepLimit */
    assessmentStepCounter: number
    /** Triggers assessment-complete closure notice on next hook call */
    assessmentCompletePending: boolean
    /** Tokens accumulated since last checkpoint or capacity-management; resets per §3.6 */
    accumulationCounter: number
    /** Token `count` at the last accumulationCounter zeroing (checkpoint, capacity entry,
     *  reset, compaction, or session start). Persisted IN PLACE OF accumulationCounter
     *  (DD-1/B5); the counter is derived on resume as max(0, count - accumulationAnchor).
     *  undefined until the first capture. */
    accumulationAnchor: number | undefined
    /** Protected items promoted during current management phase — cleared on phase exit */
    promotedCallIds: Set<string>
    /** Tracks how management phase was entered */
    phaseReason: PhaseReason
    /**
     * True during in-session reset — lifts protected-TOOL-NAME checks for existing outputs,
     * so items those rules protected become eligible. It means every PROMOTABLE occurrence is
     * promoted, so each class enters its reach when its own CP makes that class promotable.
     * Reset's step-protection lift is `resetActive`'s (§5.2).
     *
     * This said "bypasses all protection checks" until CP-036. That was false (R-7) and is // icm-sweep-allow: bypasses all protection
     * the exact overclaim §7.6 forbids: output-level file-path guards, system/SAMS/synthetic
     * exclusions and managed-output removal marks are all untouched, and reset resurrects
     * nothing.
     */
    allPromoted: boolean
    /**
     * True during in-session reset — bypasses step protection so recently produced outputs
     * are eligible (§5.2). Distinct from `allPromoted`, which carries the tool-name lift;
     * reset sets both, but they are not interchangeable.
     */
    resetActive: boolean
    /**
     * Session-lifetime reset counter, surviving compaction — a MIXED, NON-AUTHORIZING
     * diagnostic (§8.5). It is not an applied-reset history and must never be used for
     * authority or inference.
     *
     * Mixed in two directions, which is why no reader can tell the eras apart: pre-CP-042
     * values can include unapplied and passive exits, and even the CP-042 seam counted
     * applied-EMPTY exits, before CP-036 added the capacity qualification and the full
     * settlement. From CP-036 forward only a qualified completion increments it
     * (`settleAppliedReset`) — but a persisted value may still carry either legacy meaning.
     *
     * Not agent-facing, and no renderer reads it (re-verified at CP-036 change 15: every
     * occurrence is a debug-log field, persistence, or the fork copy). Label any future
     * exposure accordingly.
     */
    resetCount: number
    /** mode-optimize: set true after first capacity-triggered management; enables reset trigger */
    capacityManagementOccurred: boolean
    /** One-shot gate: true after reset availability notice (E.12) injected; prevents re-injection */
    resetNoticeShown: boolean
    /** Immutable per-session context policy selected once at enrollment. Process-local only. */
    enrolledContextAwareness: EnrolledContextAwarenessPolicy | undefined
    /** Runtime-resolved mode: "auto" resolved to "cyclic" or "optimize" based on model context limit.
     *  Written by `resolveRequestMode` (`request-mode.ts`), which v2's request driver and the
     *  cold-failure fallback call; undefined until it first runs. Used by updateContextUsage. */
    resolvedMode: ManagementMode | undefined
    /** Exit tier that triggered management phase exit (0=execute, 2=turn-end, 3=sunset).
     *  null when not exiting. Typed `ExitTier` rather than `number` so an out-of-domain
     *  value cannot reach the applier or the exit logic (CP-038 §2.8, F-45). */
    lastExitTier: ExitTier
    /** True if at least one management tool succeeded during current management phase. Used for §3.6 cycle count. */
    phaseHadManagementTool: boolean
    /** True for one step after a successful `icm-cmd promote`. Consumed by the exit evaluation to
     *  reset the within-turn sunset counter without touching token-accounting flags (§3.5, C1).
     *  Per-step, not persisted. */
    cliManagementOccurredLastStep: boolean
    /** Call IDs whose model-facing tool output has been withheld by overflow protection. Persisted
     *  with metadata only; the raw output remains in OpenCode session storage. */
    overflowWithheldCallIds: Set<string>
    /** Metadata for byte-stable in-place notices and entry directives (callID -> metadata). */
    overflowWithheldOutputs: Map<string, OverflowWithheldEntry>
    /** CP-040 §4.7 (lane B7) — the region sibling of the two fields above, keyed by
     *  `AsyncRegionKey`. SEPARATE rather than widened because a region has no callID: mixing the
     *  two domains in one `Set<string>` is the collision shape `regionGrantKey`'s co-homing rule
     *  exists to prevent, and nothing here would detect one. Metadata only; the exact callback
     *  body stays in OpenCode session storage, which is what makes the notice's locator honest. */
    overflowWithheldRegionKeys: Set<string>
    overflowWithheldRegions: Map<string, OverflowWithheldRegionEntry>
    /** True on a step where overflow withholding happened under an already-active management phase. */
    overflowEventThisStep: boolean
    /** CP-038 §9.3/§9.4 — the pre-accounting transition's overflow bound effects for THIS
     *  step, carried from `ContextUsageTransition.overflow` so the overflow projection
     *  consumes the reconciled conclusion instead of re-deriving it (PA-1).
     *  `fullProjectionRequired` records that no usable provider reading was available, so
     *  the projection must cover the current provider view rather than relax on a guess.
     *  `growthCharge` is §9.4's conservative pre-projection charge for a larger-predecessor
     *  selection (a compression undo GROWS context) — folded into the projection base, never
     *  a new summed component. Written unconditionally each accounting step, so it
     *  self-resets. Per-step transient — NOT persisted. */
    /**
     * §9.3/§9.4 — the bound effects the pre-accounting transition computed for THIS step,
     * carried to overflow rather than re-derived by it.
     *
     * `reading` is load-bearing and is why this carries an identity at all. Overflow does
     * not scan the array reconciliation scanned: `applyManagement` rebuilds `messages` in
     * place (`apply-management.ts` `removeManagedFullTools`/`filterCompressedRanges`) at
     * `hooks.ts:1504`, BETWEEN `updateContextUsage` (`:1481`) and `applyOverflowProtection`
     * (`:1518`). So overflow re-deriving "the last tokenized assistant" can select a
     * different message than the reading the count was denominated against, and
     * `readingUsable === false` is NOT equivalent to `findLastTokenizedAssistantIndex()
     * === -1`. Carrying the identity lets overflow locate the SAME reading in the array it
     * actually sees, and fall back to a full projection when that message is gone.
     */
    overflowBoundEffects: {
        fullProjectionRequired: boolean
    /**
     * R10 — this step REFUSED an unprovable projection lineage, as a decision rather than an absence.
     *
     * Distinct from "no transaction" because the two are different facts with different answers: an
     * unbound caller legitimately reads the shared scalar (the pre-transaction path R4 preserves),
     * while a refused lineage must take §5.2's null-base row. Clearing the transaction alone made
     * them identical, so the retained number was handed back under no proved currency at all.
     */
    projectionRefused?: boolean
        growthCharge: number
        reading?: ProviderReadingIdentity | null
        /**
         * §9.1 C-4 — the counter IDENTITY this step's charges are denominated in, carried for
         * exactly the reason `reading` is: overflow does not scan the array reconciliation
         * scanned, and `resolveOverflowCounter` reads provider/model off the LAST REAL USER
         * MESSAGE. Under a valid `protectedUserMessages:false`, compress does not exclude user
         * messages, so `applyManagement` can omit the newest model-bearing one between the two
         * resolution sites — a measured `o200k` → `claude2×1.35` swing inside one transform,
         * which would add a charge denominated in one currency to a base denominated in
         * another. Determinism from (model, factor) does not close it: the deterministic
         * function's INPUT changes.
         *
         * An IDENTITY rather than the resolved counter, because a counter holds closures and
         * this record must stay a plain serializable value. `resolveOverflowTokenCounter`
         * reconstructs it exactly.
         *
         * `null` means "not resolved this step" and is a real state, not a defensive one:
         * `updateContextUsage` has three guards that return before resolving, so the field is
         * cleared at entry and written only on resolution. A consumer seeing `null` falls back
         * to its own scan, which is precisely the pre-C-4 behaviour.
         */
        counter?: OverflowCounterIdentity | null
        /**
         * CP-ctx-058 §5.3 step 2 — the lineage-bound projection transaction for THIS step.
         *
         * A SUPERSET of `counter`, not a replacement: `counter` names the declared incumbent
         * overflow identity, and the transaction names the profile that actually denominates the
         * step plus the base, reading, scope and outgoing limits it was resolved against. Both are
         * kept because an unqualified route's transaction resolves THROUGH `identity`, and because
         * every consumer that predates this field keeps working when it is absent — a direct
         * `applyOverflowProtection` call with a hand-built state binds no transaction and takes
         * exactly the pre-L5a path.
         *
         * `null`/absent means "not bound this step" and is a real state for the same reason
         * `counter` has one: the three guards above the resolution in `updateContextUsage` return
         * before it exists.
         */
        transaction?: OverflowProjectionTransaction | null
        /**
         * §9.4 F-17×B-1 — what RENDER SUPPRESSION added to the view that the survival pass
         * could not see, denominated in `counter`.
         *
         * A second charge rather than a term folded into `growthCharge`, because the two are
         * produced by different passes at different points in the step and only one of them
         * can see suppression. `computeJournalReconciliation` keys purely on commit survival,
         * and a `legacy-unanchored` successor ALWAYS survives — so when F-17 filters that
         * record at render time and a predecessor it consumed reactivates, reconciliation has
         * already reported zero. The reactivated summary is also injected at its own anchor,
         * typically BEFORE the bound reading, so `estimatePostReadingGrowthForOverflow` does
         * not count it either. A sealed graph-valid case measured 25,601 unprojected tokens
         * as the regression fixture landed (23,999 on the audit probe that first found it)
         * against the default 16,000-token safety-margin-plus-operational-room allowance, and
         * no code-enforced summary bound makes that allowance an invariant.
         *
         * Written on EVERY non-speculative render (0 when nothing was suppressed), so it
         * self-resets exactly like `growthCharge` and cannot outlive the step that earned it.
         */
        suppressionCharge?: number
    }
    /** Queue-first overflow preflight applied staged management on this transform step. Transient;
     *  survives applyOverflowProtection so inject can render the queue-applied directive variant. */
    overflowQueueAppliedThisStep?: {
        opCount: number
        totalDelta: number
        guardedRemoval?: boolean
        /**
         * CP-036 §6.4 — this applied queue COMPLETED an in-session reset. Required rather
         * than optional on purpose: the directive builder runs after `completeAppliedReset`
         * has already cleared `resetActive` and cannot infer the fact, and an omittable field
         * is exactly how a fixture reproduces the silent failure the ordering constraint
         * exists to prevent.
         */
        completedReset: boolean
    }
    /** Last overflow projection snapshot for logging and one-shot directive rendering. */
    lastOverflowProjection?: OverflowProjectionSnapshot
    /** Session one-shot: OpenCode auto-compaction is on, so ICM targets usableCapacity. */
    compactionMisconfigWarned: boolean
    /** Session one-shot: overflow safety/room margins exceed the active boundary and are clamped. */
    overflowMarginConfigWarned: boolean
    /** Session one-shot: the effective protection configuration has been logged. Process-local. */
    protectionConfigLogged: boolean
    /**
     * F-6 — degraded commits (queue applied, no journal records) awaiting the operator channel.
     *
     * A COUNTER rather than a one-shot flag, because both degrade sites run outside the
     * transform — one in the `execute-management` tool, one in the overflow preflight — so
     * the event has to survive until the next step can drain it, and more than one can land
     * before that. Drained to a single warning per step (`hooks.ts`) since the consequence is
     * a session-level property, identical for every occurrence.
     *
     * Transient by design (QF-3): a degrade is reported once, to the operator who was there.
     * Nothing is outstanding after a restart, so it is not persisted.
     */
    pendingDegradeWarnings: number
    /**
     * F-17 — active blocks that could not be rendered on THIS step's authoritative pass, set
     * by `applyManagement` and drained into the operator channel a few lines later in the same
     * transform. An array rather than a counter because each block is a distinct loss (a
     * specific summary stopped rendering), so the IDs are the information.
     *
     * Same-step by construction, unlike `pendingDegradeWarnings`: the producer and the drain
     * are both inside the transform, so nothing has to survive a step boundary.
     */
    pendingUnrenderableBlockIds: number[]
    /**
     * F-17 — blocks already reported this session, so the warning fires once per block rather
     * than every step. Suppression is recomputed from raw on every transform (see
     * `applyManagement`), so without this the same condition would re-announce indefinitely.
     *
     * Transient, and deliberately NOT persisted: a block whose anchor returns renders again,
     * and a fresh process re-deriving the condition should re-report it to whoever is there.
     */
    unrenderableBlocksWarned: Set<number>
    // === Persistence transients (CP-ICM-state-persistence — NOT persisted) ===
    /** Set at every persisted-field set-site (via markPersistPending); drives the coalesced
     *  end-of-step flush (A1). Reset false on compaction. */
    persistPending: boolean
    /** Last reason passed to markPersistPending — surfaced in the flush debug log for
     *  live-verification traceability (audit F8). Not persisted; last-writer-wins per step. */
    persistPendingReason: string | undefined
    /**
     * A coalesced flush has FAILED and has not since succeeded — persistence is unhealthy.
     *
     * Distinct from `persistPending`, which is equally true for ordinary dirtiness, and from
     * `persistPendingReason`, which the flush's re-arm does NOT update (it still carries the
     * original set-site string after a failure). Neither can answer "is a write failure
     * outstanding?", which is the only question the overflow health gate needs.
     *
     * Its one reader was v1's overflow tier zero, `applyQueueOnOverflowPreflight` (§9 rule 7),
     * which declined to auto-apply while persistence was unhealthy; that orchestrator was
     * removed from the 3.x line, and so was its runtime writer, v1's coalesced flush
     * (`flushPendingPersistence`). What remains is initialization, reset and the restore-failure
     * mark in `state.ts`; nothing reads it (the v2 floor commits through Core instead), so it is a
     * removal candidate once its test fixtures move. Transient by design: nothing is outstanding
     * after a restart, so it is not persisted.
     */
    persistFailedOutstanding: boolean
    /** True for the first post-resume step: updateContextUsage reconstructs
     *  accumulationCounter from accumulationAnchor, then clears this (DD-1/B5). */
    accumulationNeedsDerive: boolean
    /** Set when a counter zeroing happened before `count` was in scope (reset in inject.ts,
     *  compaction in utils.ts); updateContextUsage captures the fresh accumulationAnchor on
     *  the next non-writeback step, then clears this (DD-1/B5). */
    accumulationAnchorNeedsReset: boolean
    /** R41 Phase A: the latest explicit accumulation zeroing (serial + cause). Process-only; replaced
     *  by the next genuine zeroing, never cleared; absent until the first. See `accumulation-zeroing.ts`. */
    accumulationZeroing?: AccumulationZeroing
    /** MED-2 (CP-ICM-sticky-baseline-accounting): set true by restoreFromPersistence when an
     *  active postManagementBaseline was rehydrated (restore has no message array to validate the
     *  anchor). Consumed ONCE in the transform head where output.messages exists — if the anchor
     *  is absent, the stale baseline is cleared. Per-resume transient — NOT persisted. */
    postManagementBaselineNeedsValidation: boolean
    /**
     * CP-040 §5.4 (lane B4): a v6 sidecar carrying region evidence was restored and its
     * witnesses have not yet been re-derived against fresh raw.
     *
     * Set by `restoreFromPersistence` ONLY when the restored graph is non-empty, and consumed
     * once in the transform head against that request's fresh raw. A witness may never be
     * trusted as a stored claim (§5.4). Per-resume transient, NOT
     * persisted; a fresh session and an empty graph both leave it false, so the ordinary path
     * pays nothing.
     *
     * Unlike the v4 flag this one gates NO version stamp. Reconciliation removes state that no
     * longer corroborates; it never produces a shape a later load must recognise, so a resume
     * that ends before it runs is simply a resume that reconciles next time.
     */
    regionReconciliationPending: boolean
    /**
     * CP-038 §4.12 row 4: the persisted sidecar was malformed or written by a newer ICM, so
     * it was REFUSED rather than loaded. Holds the user-visible recovery message.
     *
     * Non-null means ICM must not build a model request from this session: loading a refused
     * file as empty would resurrect every compressed message and every managed tool output,
     * which is exactly the "silently initialize empty/raw" §4.12 forbids. Written only by v1's
     * sidecar restore (`restoreFromPersistence`, off the 3.x runtime path); the snapshot
     * writer refuses while it is set. Process-local — a fixed or restored file clears it on
     * the next start.
     */
    persistedStateUnreadable: string | null
    /** One-shot: the `persistedStateUnreadable` recovery message has been sent to the user. */
    persistedStateUnreadableShown: boolean
    // === CP-ICM-cache-injection-gating transients (NOT persisted) ===
    /** True on the step a new user message appears (turn start). Set unconditionally each
     *  transform step from the isNewTurn computation (hooks.ts); consumed by the status-injection
     *  event predicate (inject.ts). Per-step transient — NOT persisted. */
    isNewTurnThisStep: boolean
    /** CP-ctx-065 §4.7/§7.4 — does the session's loaded history hold a stored notice (H1 marker)?
     *  Set unconditionally each transform from the history BEFORE management folds anything, so a
     *  compressed notice still counts. Read by the topology's `notices` column/`/icm context` row
     *  render condition and by the system-prompt legend flag. Per-step transient - NOT persisted. */
    historyHoldsNotice: boolean
    /** CP-ctx-065 §4.7/4.9: process-only cadence and notice-opened lifetime evidence. */
    noticeDelivery: import("./notice-delivery").NoticeDeliveryState
    /** A successful nonempty application since the last preparation, never a staging signal. */
    managementAppliedSinceNotice: boolean
    /** True on the first transform step of a management phase (managementPhaseActive false->true),
     *  regardless of entry path (capacity / init-management / reset). Drives the status line to
     *  accompany the entry-step carrier. Per-step transient - NOT persisted. */
    managementPhaseEntryThisStep: boolean
    /** managementPhaseActive value at the end of the previous transform step. Cross-step memory
     *  used only to derive managementPhaseEntryThisStep (entry = active now AND not active last
     *  step). Per-step transient — NOT persisted. */
    managementPhaseActiveLastStep: boolean
    /** Set true by the `icm-cmd promote` / `icm-cmd reset` success paths (which run through the
     *  CLI/IPC path, not the transform) to make the status line accompany the CLI event on the next
     *  transform. Distinct from cliManagementOccurredLastStep (audit M1): that flag is consumed by
     *  updateContextUsage's exit evaluation BEFORE inject runs, so it cannot carry status; and
     *  reset entering an already-active phase leaves managementPhaseEntryThisStep false (audit M2).
     *  Consumed by the inject event predicate, cleared after inject. Per-step transient — NOT
     *  persisted. Does NOT touch sunset-reset accounting. */
    managementStatusDueThisStep: boolean
    /**
     * CP-ctx-065 §6 - the reset episode's record, written by a successful `icm-cmd reset` that
     * arrived through the invoker fence. It names the invoking Bash call, whose returned output
     * the `tool.execute.after` handler extends with `reset.md`; it holds the episode's one
     * first-presentation check, which the first preparation after initiation settles (the method
     * is in the view ICM sends) or fails (the reset elevation ends); and for the rest of the
     * episode it is the boundary CP-038 QF-4's `reset` row watches, ending the elevation when
     * cleanup removes that call.
     *
     * Belongs to the episode that wrote it. `resetActive` is set only beside this write, and
     * every reset end clears `resetActive`, so a record seen while `resetActive` is false is a
     * completed or cancelled episode's and is retired (its pending check dropped). Process-local
     * - NOT persisted: a restart ends the reset phase, and a fresh reset writes a fresh record.
     */
    resetCarrier: ResetCarrierRecord | null
    /**
     * Set when this preparation ended a reset elevation without completing it - its method was
     * not presented, or cleanup removed its initiating call. Read by the phase decision and by
     * the notice build, which writes CP-ctx-065 §8.6's matching disclosure and withholds the
     * reset-availability notice beside it. Cleared after the notice build. Per-step transient -
     * NOT persisted.
     */
    resetEndThisPreparation: ResetEnd | null
}

/** CP-ctx-065 §6 - see `SessionState.resetCarrier`. */
export interface ResetCarrierRecord {
    /** The invoking Bash call, as the IPC invoker fence resolved it before reset's authority changed. */
    invoker: ToolCallBoundary
    /** True once the after-hook has appended the method to that call's output; it appends once. */
    appended: boolean
    /** True until the first-presentation check has found the method in the view ICM sends. */
    presentationPending: boolean
    /**
     * The management phase this reset retargeted, or null when reset opened the phase itself.
     * An elevation that ends without completing returns that phase to its reason
     * and does not close it; the ordinary exit rules govern it from there (§6: the phase is
     * decided as it would be without reset).
     */
    retargetedPhase: RetargetedPhase | null
}

/** CP-ctx-065 §6 - the phase a reset entered inside, as it stood before reset retargeted it. */
export interface RetargetedPhase {
    reason: PhaseReason
}

/** CP-ctx-065 §6 / CP-038 QF-4 - why a reset elevation ended without completing. */
export type ResetEndCause = "protocol-not-presented" | "invoker-gone"

/** How the phase was decided after a reset elevation ended without completing. */
export type ResetEndPhaseOutcome = "restored" | "capacity" | "overflow" | "closing" | "inactive"

/** CP-ctx-065 §6 - see `SessionState.resetEndThisPreparation`. */
export interface ResetEnd {
    cause: ResetEndCause
    /** As `ResetCarrierRecord.retargetedPhase`, carried past the record's retirement. */
    retargetedPhase: RetargetedPhase | null
    /** Staged operations the end cleared. */
    discardedOps: number
    /** Set once the phase is decided, after this preparation's overflow handling. */
    phase?: ResetEndPhaseOutcome
}

// ============================================================================
// CP-038 — Representation-aware management: v4 type surface
//
// Transcribed from CP-038 §2.3 (output revision journal), §2.13 (total active-
// representation algebra), §2.14 (authored-order key), §2.15 (compression journal),
// §2.8 (pre-accounting transition), §4.12 (init control record) and §6.1 (unbound
// plan / bound candidate).
//
// Two deliberate absences, both user rulings recorded in §12.1:
//   DD-60 — NO SourceMessageEvidence / SourcePartEvidence / CompressionFidelityEntry
//           and NO `host` fingerprint. The source-fidelity evidence subsystem is cut.
//           This entry used to continue "restore honesty is carried at restore time by a
//           check for the host's own `[Old tool result content cleared]` literal" — an
//           intent, never an implementation. No restore result surface exists (undo is
//           implicit, by replay skip), and that literal's only executable occurrence is
//           overflow projection accounting. DD-60 named the marker check as the cut
//           subsystem's replacement, so the disclosure need is UNSERVED, not discharged;
//           CP-038 records it as an open seam awaiting a ruling.
//   DD-61 — NO reservation ledger (MutationSnapshot / MutationLedgerState /
//           MutationReservation / MutationWaitSlot). That apparatus is `unresolved
//           pending evidence`. `AuthoredMutationKey` is retained unconditionally as a
//           structure (§4.1): §4.7 sorts the bound candidate by it, every compression
//           record carries it as replay position and record identity (CJ-1), and
//           CP-033's SR-2 rests on it.
// ============================================================================

// --- §2.3 Tool-output revision journal (Option A) ---------------------------

/**
 * One stored form of a tool output's body. Raw is the implicit base and is never
 * stored as a revision. `legacy-opaque` exists only for v3→v4 migrated replacements
 * that were genuinely VISIBLE under the v3 renderer (§16); it is non-remanageable.
 *
 * There is deliberately NO legacy-opaque "error" form: v3's replacement application
 * required `status === "completed"` (apply-management.ts), so an error-status
 * replacement was invisible and must not become visible across the upgrade (DD-38).
 */
export type ToolRepresentation =
    | { kind: "prune" }
    | { kind: "extract-distill"; text: string }
    | { kind: "legacy-opaque"; form: "edit" | "write"; text: string }
    | {
          kind: "legacy-opaque"
          form: "question"
          text: string
          /** Preserves BOTH v3 byte-states: whether `input.questions` was scrubbed (B4). */
          questionInput: "raw" | "scrubbed"
      }

/** Exact tool-call part boundary (CB-3). */
export interface ToolCallBoundary {
    kind: "tool-call"
    messageId: string
    partId: string
    callId: string
}

/**
 * Exact raw request-tail boundary (CB-4) used by overflow auto-apply, which has no
 * execute tool part. Survival requires the same message AND the same authoring-message
 * part sequence through the same last part, so part-level cleanup of that message
 * invalidates the commit even though the message object survives.
 */
export interface RawRequestTailBoundary {
    kind: "request-tail"
    messageId: string
    messageCreatedAt: number
    tailPartId: string
    tailPartIndex: number
    /** Fingerprint of the ordered raw part IDs through the tail part. */
    orderedPartIdsFingerprint: string
}

export type CommitBoundary =
    | ToolCallBoundary
    | RawRequestTailBoundary
    /** `/icm sweep` coarse-live boundary (D-B) — outside the exact-predecessor guarantee. */
    | { kind: "after-part"; messageId: string; partId: string }
    /** Migration only. */
    | { kind: "legacy-message"; messageId: string }
    /** Migration only; always-surviving (D-D). */
    | { kind: "legacy-unanchored" }

export interface ToolRevision {
    representation: ToolRepresentation
    commit: CommitBoundary
    /** REQUIRED on any post-v4 commit; absent only on a migrated legacy baseline. */
    authoredKey?: AuthoredMutationKey
    source?: "prune" | "extract-distill" | "compress-induced" | "sweep"
}

/** `state.manage.revisions` — append-only ordered revisions per target callID. */
export type ToolRevisionJournal = Record<string, ToolRevision[]>

// --- §2.14 Authored-order key (structure retained unconditionally, DD-61) ----

/**
 * Authored position of a mutation, derived from authoritative raw message/part order.
 * Lexicographic order is (messageOrdinal, partIndex, partId, callId); messageCreatedAt
 * and messageId validate the ordinal rather than ordering it.
 */
export interface AuthoredMutationKey {
    messageOrdinal: number
    messageCreatedAt: number
    messageId: string
    partIndex: number
    partId: string
    callId: string
}

// --- §2.15 Compression-undo journal -----------------------------------------

export interface ConsumedBlockEvidence {
    blockId: number
    producerKind: "exact-compress" | "legacy-compress"
    anchorMessageId: string
    storedSummaryFingerprint: string
}

export interface PreserveEvidence {
    callId: string
    parentMessageId: string
    reason: "configured-protection" | "authored-preserve"
}

/** Immutable across forks — proves the ORIGINAL candidate or migration. */
export type CompressionOriginProof =
    | { kind: "bound-candidate"; originBoundFingerprint: string }
    | { kind: "legacy-migration"; originMigrationFingerprint: string }

export interface ForkLineageHop {
    sourceSessionId: string
    targetSessionId: string
    sourceRecordIntegrityFingerprint: string
    sourceForkBoundary: {
        lastCopiedMessageId: string
        lastCopiedPartId?: string
        mappingFingerprint: string
    }
}

export interface CompressionRecordIntegrity {
    /** Immutable across forks. */
    originProof: CompressionOriginProof
    forkLineage: ForkLineageHop[]
    /** Proves the current/remapped record; excludes its own field. */
    recordIntegrityFingerprint: string
}

export interface ExactCompressCommitRecord extends CompressionRecordIntegrity {
    kind: "exact-compress"
    authoredKey: AuthoredMutationKey
    /** Exact inclusive source order — the partition domain for graph validation. */
    selectedSourceMessageIds: string[]
    removableMessageIds: string[]
    /** Complete raw IDs suppressed while this record survives, incl. inherited omissions.
     *  Drives replay AND restore: exactly what re-appears when the commit does not survive. */
    omittedMessageIds: string[]
    retainedMessageIds: string[]
    /** omitted − preCommitDerivedOmitSet. Accounting only. */
    marginallyNewlyOmittedMessageIds: string[]
    /** Visible output transitions in surviving parents. */
    inducedOutputIds: string[]
    createdBlockId: number
    anchorMessageId: string
    /** Exact header + expanded body + footer bytes, using the real allocated ID. */
    storedSummary: string
    consumedBlocks: ConsumedBlockEvidence[]
    preserveEvidence: PreserveEvidence[]
    commit: CommitBoundary
}

/** v3-migrated block: topology and commit are unattributable, so never exact-undoable. */
export interface LegacyCompressRecord extends CompressionRecordIntegrity {
    kind: "legacy-compress"
    createdBlockId: number
    anchorMessageId: string
    storedSummary: string
    commit: { kind: "legacy-unanchored" }
    /**
     * Consumed-block edges, present only on a record materialized by the CB-3 DEGRADE path.
     *
     * A v3-migrated block has none — v3 recorded no consumption. A degraded successor does,
     * and must: it is applied to the flat stores (where `upsertCompressedSummary` drops the
     * predecessor) while the journal writers are skipped, so without this edge the
     * predecessor's own exact record would survive with nothing recording its consumption
     * and replay would resurrect it (F-1). The record makes no exactness claim — its commit
     * is `legacy-unanchored`, so it always survives and is never exact-undoable — but the
     * consumption it records is real and replay honours it.
     */
    consumedBlocks?: ConsumedBlockEvidence[]
}

/**
 * CP-033 §4.5 — `prune bN`: a record that REMOVES a block and creates none.
 *
 * WHY IT CARRIES A `createdBlockId` AT ALL, since it names no rendered block. Replay is one
 * ascending-`createdBlockId` pass (CJ-1 as landed by F-1), and every structural gate keys on
 * that field: validation requires a positive, unique, below-high-water ID on every record; the
 * forward-edge rule is `edge.blockId < createdBlockId`; migration fails a record without one.
 * Allocating from the existing monotonic high-water therefore buys causal position, forward-edge
 * validity and uniqueness from machinery that already exists, against one narrow replay branch.
 *
 * CP-038's DD-57(b) originally granted `authoredKey` as the replay position for a non-creating
 * record. That mechanism does not exist: F-1's rewrite removed the authored-order walk it
 * presupposed, `authoredKey` is consumed only at bind, and Wave 1 fenced this seam as UNDEFINED
 * for CP-033's entry re-trace. Both documents are corrected; this is the resolved form.
 *
 * The allocated ID names nothing, and that is SAFE rather than novel: an allocated-but-never-
 * rendered ID already occurs for every skipped (undone) record, because replay `continue`s
 * before the `set`. Nothing in the tree assumes a bijection between allocated IDs and rendered
 * blocks — `migration.ts` states the high-water is "the ceiling of everything ever allocated,
 * not of what is active now".
 *
 * It deliberately carries NO `anchorMessageId` and NO `storedSummary`. It anchors nothing and
 * stores nothing; §4.5's "no successor, no stub, no tombstone" is about the rendered view, and
 * duplicating the predecessor's bytes here would mint a second copy that could drift from the
 * predecessor's own append-only record.
 *
 * Undo is structurally identical to replacement's: the commit is real and survival-filtered, so
 * skipping the record means its consumed edge never applies and the block returns.
 */
export interface BlockRemovalRecord extends CompressionRecordIntegrity {
    kind: "block-removal"
    authoredKey: AuthoredMutationKey
    /** Allocated from the monotonic high-water. Names no rendered block — see above. */
    createdBlockId: number
    /**
     * One edge per block removed by the authored prune call — NOT one edge, and not one record
     * per block. `prune b1 b2` is a single authored act, so it yields a single record carrying
     * two edges; undo is per record, and splitting it would let a partial undo produce a state
     * the agent never authored. Non-empty is the record-local rule graph validation enforces.
     */
    consumedBlocks: ConsumedBlockEvidence[]
    commit: CommitBoundary
}

export type CompressJournalRecord =
    | ExactCompressCommitRecord
    | LegacyCompressRecord
    | BlockRemovalRecord

/**
 * The records that CREATE a rendered block — i.e. everything a `CompressSummary` can be built
 * from.
 *
 * This exists to make the replay branch a COMPILE-TIME obligation rather than a discipline.
 * `toSummary` accepts only this narrower type, so `activeBlocks.set(record.createdBlockId,
 * toSummary(record))` does not typecheck until the caller has excluded the non-creating arm.
 * A future fourth kind gets the same treatment for free: if it creates a block it joins this
 * union, and if it does not, every `toSummary` call site fails to compile until it is handled.
 */
export type BlockCreatingRecord = ExactCompressCommitRecord | LegacyCompressRecord

export type CompressJournal = CompressJournalRecord[]

// ============================================================================
// CP-ctx-054 Addendum 1 Rev3, Lane 2 (2026-09-04) — inert output-authority
// candidate domain. INERT: nothing below is constructed, read, or persisted by
// any live producer or consumer. `ExactCompressCommitRecord`, `ToolRevision`,
// `ToolRevisionJournal`, `PreserveEvidence`, `Manage`, and `PERSISTED_VERSION`
// (persistence.ts) remain the sole live authority, unchanged byte-for-byte by
// this block.
//
// Naming note: the Addendum's own §3.8/§3.11 code blocks name two of these
// types `ToolRevisionStream` and (its per-callID map) `ToolRevisionJournal` —
// the latter collides with the LIVE `ToolRevisionJournal` alias above
// (`Record<string, ToolRevision[]>`). Per the Addendum's own Lane-2 guidance
// ("prefer a separate candidate type over making current persisted records
// ambiguous"), the map is named `ToolRevisionStreamJournal` here instead;
// every other type keeps the Addendum's own name. Pure validators for this
// domain live in `./output-authority-candidate-validators.ts`, a leaf module
// that imports only from this file — so no import cycle can form between this
// inert domain and the live compression journal.
// ============================================================================

/**
 * Addendum §3.8 — the admissible reasons a parent survives a compress that removes its
 * selected siblings. Declaration order is the CANONICAL order `parentBases` must follow (see
 * `CANONICAL_SURVIVING_PARENT_BASIS_ORDER` in the validators module).
 */
export type SurvivingParentBasis =
    | "authored-retained"
    | "configured-protection"
    | "file-hold"
    | "step-hold"
    | "protected-user"
    | "callback-hold"

/**
 * CP-ctx-054 Addendum 1 Rev3, Lane 3 (integration review correction, item A) — the transient,
 * never-persisted evidence a real compress stage records so the shared candidate-topology
 * derivation (`deriveExactCandidateTopologyFromStagedOperation`) can consume real staged facts
 * at compile/test time instead of re-deriving classification from scratch.
 *
 * `externalBases` is keyed by PARENT MESSAGE, not tool call ID — deliberately, correcting the
 * first Lane-3 pass's design: "protected-user" and "callback-hold" are inherently message-scale
 * (a protected user message, or an async-callback message whose Task hold or step protection
 * applies to the WHOLE message), and a callback's hold may have no synchronous call ID to key
 * on at all. Message-keying is also simply correct for "configured-protection"/"file-hold"/
 * "step-hold", which are naturally tool-scoped in `compress.ts`'s own classification but are
 * resolved to their parent message before being recorded here, since that is the granularity
 * `outputEffects`/`parentBases` actually needs.
 *
 * Never includes `"authored-retained"` (compound preserve is resolved separately, from
 * `preserveCallIds`, at topology-derivation time — it is not "evidence" `compress.ts` observes
 * so much as the operation's own authored intent) or `"message-preserve"` (carried separately
 * via `messagePreserveIds`; DD-U1 Option A makes it a total output-effect SUPPRESSION signal,
 * never a basis a surviving effect can carry).
 */
export interface StagedCompressOutputAuthorityEvidence {
    /** Message-ref `preserve` targets — DD-U1 Option A total exclusion, not a basis. */
    messagePreserveIds: string[]
    /**
     * Every parent message carrying at least one externally-held (non-compound-preserved)
     * output, and every applicable basis for it, in Lane-2 canonical order
     * (`CANONICAL_SURVIVING_PARENT_BASIS_ORDER`). Stable, raw-transcript-ordered, and
     * duplicate-free by parent message.
     */
    externalBases: Array<{ parentMessageId: string; parentBases: SurvivingParentBasis[] }>
}

/**
 * Addendum §3.8 — total, parent-linked candidate replacement for
 * `ExactCompressCommitRecord.inducedOutputIds`. Every compress-owned output appears exactly
 * once: either subsumed with its directly removed parent, or a surviving-parent revision
 * naming every currently applicable basis.
 */
export type CompressOutputEffect =
    | {
          callId: string
          parentMessageId: string
          disposition: "surviving-revision"
          parentBases: SurvivingParentBasis[]
      }
    | {
          callId: string
          parentMessageId: string
          disposition: "subsumed-by-parent-removal"
      }

/**
 * Addendum §3.8 — candidate shape for `ExactCompressCommitRecord` with `outputEffects` (total,
 * parent-linked) replacing `inducedOutputIds`, and `preserveEvidence.reason` narrowed to
 * `"authored-preserve"` (DD-1B retires the unreachable `"configured-protection"` arm).
 *
 * DERIVED via `Omit`, not an independently hand-copied interface: the live v6 record, its
 * fingerprint projection, and its persistence behavior are unchanged byte-for-byte by this
 * lane, and every field this type does NOT explicitly override (including any future field
 * added to `ExactCompressCommitRecord`, e.g. by a later CP) is inherited structurally rather
 * than duplicated — so it cannot silently diverge from the live shape by omission. Only the
 * two fields Rev3 actually changes are named here.
 */
export type ExactCompressCommitRecordCandidate = Omit<
    ExactCompressCommitRecord,
    "inducedOutputIds" | "preserveEvidence"
> & {
    /** Replaces the live record's `inducedOutputIds: string[]`. */
    outputEffects: CompressOutputEffect[]
    preserveEvidence: Array<{ callId: string; parentMessageId: string; reason: "authored-preserve" }>
}

/**
 * CP-ctx-054 Addendum 1 Rev3, Lane 3 (§3.2 A2 / §3.8 C1; integration review correction pass 3)
 * — the complete, parent-linked exact-compress topology BEFORE bind allocates a block ID,
 * anchor, stored summary, or commit boundary. A strict subset of
 * `ExactCompressCommitRecordCandidate`'s own topology fields, computed by the ONE shared
 * derivation (`deriveExactCandidateTopology` / `deriveExactCandidateTopologyFromStagedOperation`
 * in `./exact-candidate-topology.ts`) and used by `compileQueue`'s inert per-draft candidate and
 * direct candidate tests. Live staging remains message-only until authority cutover.
 *
 * Declared HERE rather than in `exact-candidate-topology.ts` (where earlier Lane-3 passes
 * defined it locally) so that `BoundaryFreeCompressDraft` can reference it without a type-only
 * import cycle: `exact-candidate-topology.ts` already imports several types FROM this file, so
 * this file importing a VALUE-BEARING type back from it would create the cycle `types.ts` →
 * `exact-candidate-topology.ts` → `types.ts`. Single-homing every cross-module Addendum shape
 * here — as `SurvivingParentBasis`, `CompressOutputEffect`, `StagedCompressOutputAuthorityEvidence`,
 * and `ExactCompressCommitRecordCandidate` already are — avoids the question entirely.
 */
export interface ExactCandidateTopology {
    selectedSourceMessageIds: string[]
    removableMessageIds: string[]
    retainedMessageIds: string[]
    omittedMessageIds: string[]
    outputEffects: CompressOutputEffect[]
    preserveEvidence: Array<{ callId: string; parentMessageId: string; reason: "authored-preserve" }>
}

/**
 * Exhaustive result of deriving one operation's `ExactCandidateTopology` against one raw
 * snapshot. Each invalid reason names EXACTLY which totality obligation failed — "a preserve
 * target doesn't resolve", "an ordinary output target doesn't resolve" (the old silent-`continue`
 * defect this Addendum closes), "a removal message isn't in raw at all", and "a surviving
 * classification with no basis" (the input is inconsistent with the raw snapshot it claims to
 * describe) — rather than conflating them into one opaque `false`, so a caller can report or gate
 * on the specific failure.
 */
export type ExactCandidateTopologyResult =
    | { readonly valid: true; readonly topology: ExactCandidateTopology }
    | {
          readonly valid: false
          readonly reason: "ambiguous-raw-identities"
          readonly duplicateCallIds: readonly string[]
          readonly duplicateMessageIds: readonly string[]
      }
    | {
          readonly valid: false
          readonly reason: "unresolved-preserve-targets"
          readonly unresolvedCallIds: readonly string[]
      }
    | {
          readonly valid: false
          readonly reason: "unresolved-output-targets"
          readonly unresolvedCallIds: readonly string[]
      }
    | {
          readonly valid: false
          readonly reason: "unresolved-removal-targets"
          readonly unresolvedMessageIds: readonly string[]
      }
    | {
          readonly valid: false
          readonly reason: "impossible-surviving-parent"
          readonly callId: string
          readonly parentMessageId: string
      }

/**
 * CP-ctx-054 Addendum 1 Rev3, Lane 3 (item 1) — the inert per-draft candidate `compileQueue`
 * attaches for every counted real compress. See `BoundaryFreeCompressDraft.outputAuthorityCandidate`
 * for the non-ingestion guarantee. A derivation failure is carried as a `PlanError` (reusing the
 * exact shape `compileQueue` already uses for `missing-authored-key`/`compile-threw`, so a test
 * can discriminate the reason without a second error vocabulary) — but, unlike a `PlanError`
 * pushed into `compileQueue`'s own `errors` array, this one does NOT invalidate the surrounding
 * plan: it answers a question about the future authority-cutover candidate, not about whether
 * today's v6 compile may proceed. `PlanError.seq` is always this draft's own operation `seq`.
 */
export type CompressOutputAuthorityCandidate =
    | { readonly valid: true; readonly topology: ExactCandidateTopology }
    | { readonly valid: false; readonly error: PlanError }

/**
 * Addendum §3.11 — a migration barrier's stored form: either an ordinary `ToolRepresentation`
 * or the migration-only `raw-baseline` marker meaning "the model's visible form at cutover was
 * the fresh raw target, not a stored body".
 */
export type MigrationBarrierRepresentation = ToolRepresentation | { kind: "raw-baseline" }

/**
 * Addendum §3.11 — the one-time migration boundary appended to a migrated stream. `commit` is
 * deliberately restricted to the two migration-only `CommitBoundary` kinds; only the migration
 * adapter may construct one.
 */
export interface MigrationBarrierRevision {
    source: "migration-barrier"
    representation: MigrationBarrierRepresentation
    commit: Extract<CommitBoundary, { kind: "legacy-message" | "legacy-unanchored" }>
}

/**
 * Addendum §3.11 — candidate per-call revision stream: an explicit `renderFrom` floor beside
 * the ordered revisions, so a migrated stream's cutline is a validated property of the stream
 * itself rather than an array position inferred elsewhere. For a non-migrated stream
 * `renderFrom` is always `0` and no `MigrationBarrierRevision` appears; for a migrated stream
 * exactly one appears, at `revisions[renderFrom]`. See `validateToolRevisionStreamShape` in
 * the validators module.
 */
export interface ToolRevisionStream {
    revisions: Array<ToolRevision | MigrationBarrierRevision>
    renderFrom: number
}

/**
 * Addendum §3.11 — candidate per-callID map of `ToolRevisionStream`. Named distinctly from the
 * LIVE `ToolRevisionJournal` (`Record<string, ToolRevision[]>`, above) — see this block's
 * opening note.
 */
export type ToolRevisionStreamJournal = Record<string, ToolRevisionStream>

/**
 * Addendum §3.11 — a syntactically valid but semantically unresolved legacy output baseline:
 * preserved old-state bytes that migration could not attribute to a unique origin. Quarantined
 * rather than activated — its only three intended consumers are strict load validation, an
 * operator migration diagnostic, and retirement/filtering on full compaction, session
 * deletion, or fork. It never feeds materialization, eligibility, accounting, or automatic
 * activation.
 */
export interface UnresolvedLegacyOutputBaseline {
    callId: string
    marked: boolean
    replacement?: string
    origin?: ManageOrigin
    /**
     * Complete, already-v6-validated pre-cutover revision bytes for this unresolved call.
     * Quarantine is conservation, not activation: these rows are never selected, rendered,
     * counted, or consulted as an authority grant.
     */
    revisions: ToolRevision[]
}

/**
 * Addendum §3.11 — the post-cutover replacement for the RETIRED flat trio (`manage.toolIds`,
 * `manage.origins`, and top-level `extractDistillReplacements`) as output-visibility authority.
 * `outputRepresentationAuthority: "journal"` is no longer a future marker: the cutover has
 * happened — `state.ts`'s SessionState initializer constructs `outputAuthority.outputs` with
 * exactly this shape (`outputRepresentationAuthority: "journal"`, `revisions: {}`,
 * `unresolvedLegacyOutputBaselines: []`) as the live default, and CP-ctx-053/054 assign it from
 * `installBoundCommit`/migration on every commit and restore.
 */
export interface OutputRepresentationState {
    outputRepresentationAuthority: "journal"
    revisions: ToolRevisionStreamJournal
    unresolvedLegacyOutputBaselines: UnresolvedLegacyOutputBaseline[]
}

// --- §2.13 Total active-representation algebra ------------------------------

export type TerminalToolForm =
    | "ordinary-completed"
    | "ordinary-error"
    | "question-completed"
    | "question-error"
    | "edit-completed"
    | "edit-error"
    | "write-completed"
    | "write-error"

export type DeepReadonly<T> = T extends (...args: any[]) => any
    ? T
    : T extends readonly (infer U)[]
      ? readonly DeepReadonly<U>[]
      : T extends object
        ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
        : T

export interface RawMessageIndex {
    orderedMessageIds: readonly string[]
    orderedToolCallIds: readonly string[]
    messagesById: ReadonlyMap<string, DeepReadonly<WithParts>>
    messageIndexById: ReadonlyMap<string, number>
    toolRankByCallId: ReadonlyMap<string, number>
    partsByMessageId: ReadonlyMap<string, {
        orderedIds: readonly string[]
        ids: ReadonlySet<string>
        toolPairs: ReadonlySet<string>
    }>
    toolsByCallId: ReadonlyMap<
        string,
        {
            parentMessageId: string
            messageIndex: number
            partIndex: number
            partId: string
            tool: string
            status: unknown
        }
    >
    /** Duplicate call IDs are fail-closed candidate evidence; lookup keeps the first occurrence. */
    duplicateToolCallIds: ReadonlySet<string>
    duplicateMessageIds: ReadonlySet<string>
}

export interface DerivedCompressionView {
    omittedMessageIds: ReadonlySet<string>
    compressedParentCallIds: ReadonlySet<string>
    activeBlocks: ReadonlyMap<number, CompressSummary>
}

export interface WithholdingView {
    withheldCallIds: ReadonlySet<string>
    storageOnlyCallIds: ReadonlySet<string>
}

export interface NativeCompactionView {
    compactedCallIds: ReadonlySet<string>
}

export interface MaterializationSnapshot {
    raw: RawMessageIndex
    targetCallIds: readonly string[]
    journal: ToolRevisionJournal
    compressionView: DerivedCompressionView
    withholdingView: WithholdingView
    nativeCompactionView: NativeCompactionView
}

export interface TargetAddress {
    callID: string
    parentMessageId: string
    partId: string
}

export interface ResolvedTargetBase extends TargetAddress {
    messageCreatedAt: number
    partIndex: number
    tool: string
    rawParent: DeepReadonly<WithParts>
    rawPart: DeepReadonly<ToolPart>
}

export interface ResolvedTerminalTarget extends ResolvedTargetBase {
    kind: "terminal"
    form: TerminalToolForm
    status: "completed" | "error"
}

export interface ResolvedNonterminalTarget extends ResolvedTargetBase {
    kind: "nonterminal"
    family: "ordinary" | "question" | "edit" | "write"
    status: "pending" | "running" | "unknown"
}

export type ResolvedTargetIdentity = ResolvedTerminalTarget | ResolvedNonterminalTarget

export type TargetAbsentReason = "missing-target" | "missing-parent" | "missing-part" | "fork-filtered"

/**
 * AM-2: identity resolution can return `absent` WITHOUT fabricating a parent/part.
 * `materializeActiveOutput` never requires rawParent/rawPart on that branch.
 */
export type TargetIdentityResolution =
    | { kind: "present"; target: ResolvedTargetIdentity }
    | { kind: "absent"; callID: string; reason: TargetAbsentReason }

/** The concrete visible form an active `kind:"prune"` revision renders as, per §2.11. */
export type ActivePruneRepr =
    | { kind: "ordinary-stub"; form: "ordinary-completed"; text: string }
    | { kind: "question-input-scrub"; form: "question-completed"; retained: "host-output" }
    | {
          kind: "question-error-input-scrub"
          form: "question-error"
          retained: "host-error-or-interrupted-output"
      }
    | { kind: "error-input-scrub"; form: "ordinary-error"; retained: "host-error-or-interrupted-output" }

/** ICM body/form after materialization, BEFORE request adornment (AM-4). */
export type CanonicalToolPart = DeepReadonly<ToolPart>

export type ExternalBodylessReason =
    | "overflow-withheld"
    | "storage-only"
    | "native-compacted"
    | "compressed-parent"

/**
 * AM-1: closed/total algebra. Every visible-body variant carries an immutable,
 * already-materialized `canonicalPart` so consumers never reach back to host raw.
 * `journal-part-removed`, `external-bodyless`, `nonterminal` and `absent` expose no
 * live part, so hidden source cannot be resurrected.
 */
export type ActiveOutput =
    | {
          kind: "raw-terminal"
          source: "raw"
          form: TerminalToolForm
          address: TargetAddress
          canonicalPart: CanonicalToolPart
      }
    | {
          kind: "journal-body"
          source: "extract-distill"
          form: "ordinary-completed"
          address: TargetAddress
          text: string
          canonicalPart: CanonicalToolPart
      }
    | {
          kind: "journal-prune"
          source: "prune"
          address: TargetAddress
          representation: ActivePruneRepr
          canonicalPart: CanonicalToolPart
      }
    | {
          kind: "journal-part-removed"
          source: "prune"
          address: TargetAddress
          form: "edit-completed" | "edit-error" | "write-completed" | "write-error"
      }
    | {
          kind: "legacy-opaque-edit-write"
          address: TargetAddress
          form: "edit" | "write"
          text: string
          canonicalPart: CanonicalToolPart
      }
    | {
          kind: "legacy-opaque-question"
          address: TargetAddress
          form: "question"
          text: string
          questionInput: "raw" | "scrubbed"
          canonicalPart: CanonicalToolPart
      }
    | { kind: "external-bodyless"; address?: TargetAddress; reason: ExternalBodylessReason }
    | { kind: "nonterminal"; address: TargetAddress; status: "pending" | "running" | "unknown"; historicalPartSuppressed?: true }
    | { kind: "absent"; callID: string; reason: TargetAbsentReason }

export type ActiveRepresentationTable = ReadonlyMap<string, ActiveOutput>

// --- §2.13 Request presentation (post-materialization only, AM-4) -----------

export type RequestPresentationOperation =
    | {
          kind: "append-message"
          message: DeepReadonly<WithParts>
          reason: "status" | "phase" | "directive" | "recovery"
      }
    | {
          kind: "append-part-text"
          messageId: string
          /**
           * Identity of the part that carries the text: an existing tool part when
           * `carrier` is `tool-output`, or the deterministic id the new text part is
           * minted with when it is `text-part`.
           */
          partId: string
          text: string
          reason: "message-id"
          /**
           * ADDED beyond §2.13's three fields. `<icm-id>` reaches an assistant message
           * through its last tool output and a user or text-only assistant message through
           * a text part of its own; the two differ in whether the carrier already exists.
           * §2.13 gives `append-part-text` an address but no way to say which, and inferring
           * it from `partId`'s presence in the request would make a typo'd address silently
           * mint a part instead of failing. Naming it keeps the applier total and
           * fail-closed on both branches.
           */
          carrier: "tool-output" | "text-part"
      }
    | {
          kind: "replace-tool-output"
          callID: string
          text: string
          reason: "overflow-withheld" | "overflow-recovery"
      }
    /**
     * CP-040 §4.7 (DR-7, lane B7) — overflow withholding over an async callback REGION.
     *
     * A SEPARATE KIND RATHER THAN A WIDENED `replace-tool-output`, for two reasons that are
     * structural rather than stylistic. The address is different: a region has no CallID and is
     * reached by MessageID + PartID, so the sibling's `toolPartsByCallId` index cannot find it.
     * And the WRITE TARGET is different: `replace-tool-output` assigns `part.state.output` on a
     * tool part, whereas this assigns `part.text` on a text part.
     *
     * `text` IS THE COMPLETE CANONICAL PART, never the bare notice. DR-7: withholding "replaces
     * only that region's interior and preserves the exact envelope" — so the producer composes
     * `prefix + notice + suffix` from the live bytes and hands the whole part text here. Writing
     * the bare notice would destroy the `<task id=… state=…>` envelope that carries the child
     * SessionID the notice itself directs the agent to.
     */
    | {
          kind: "replace-async-region-part-text"
          messageId: string
          partId: string
          text: string
          reason: "overflow-withheld"
      }

export interface RequestPresentationPlan {
    operations: readonly RequestPresentationOperation[]
}

// --- §2.11 Operation classification -----------------------------------------

/** The management operations the §2.11 matrix is total over. */
export type MatrixOperation = "prune" | "extract-distill"

export type OperationRejectReason =
    | "target-absent"
    | "bodyless"
    | "nonterminal"
    | "legacy-opaque"
    | "no-body"
    | "question-form"
    | "error-form"
    | "full-part-removed"
    | "edit-write-invisible"

/**
 * §2.11 is TOTAL and SINGLE-VALUED over tool-output occurrences: each cell is exactly
 * one enum. `supported` carries the concrete transform so result templates, valuation
 * and commit-time revalidation all consume this one classification.
 */
export type OperationClassification =
    | { kind: "supported"; transform: "stub" | "replacement" | "input-scrub" | "full-part-removal" }
    | { kind: "idempotent" }
    | { kind: "reject"; reason: OperationRejectReason }

// --- §2.8 Pre-accounting transition -----------------------------------------

/**
 * EXACT exit-tier domain — never a bare `number`/`string` (F-45).
 *
 * Single-homed here and re-exported by `phase-transitions.ts`, which declared it first.
 * CP-038 §2.8 says to "import the named type if defined"; two identical declarations
 * would be a drift seam between same-named exports, so there is exactly one.
 */
export type ExitTier = 0 | 2 | 3 | null

export interface ProviderReadingIdentity {
    messageId: string
    stepFinishPartId: string
    timeCreated: number
}

/** Message-level provenance does not fabricate the journal's required step-finish ID. */
export interface AcceptedReadingBinding {
    readonly sessionId: string
    readonly reading: Readonly<
        Omit<ProviderReadingIdentity, "stepFinishPartId"> & { stepFinishPartId?: string }
    >
    readonly identity: Readonly<OrdinaryReadingIdentity>
    readonly conflicted?: true
}

/**
 * §9.1 C-4 — the resolved INPUT to `resolveOverflowTokenCounter`, carried so one transform
 * denominates every charge and the projection those charges adjust in a single currency.
 *
 * Homed beside `ProviderReadingIdentity` because they answer the same question — *what was
 * this count measured against* — and travel on the same record for the same structural
 * reason: `applyManagement` rebuilds the message array between the step's two accounting
 * sites, so neither the reading nor the model can be re-derived reliably downstream of it.
 *
 * Deliberately structural rather than a re-export of the resolver's inline parameter type:
 * `token-utils` must not import the state barrel (that closes a runtime cycle), so the two
 * agree by shape, and `resolveOverflowTokenCounter` accepts this directly.
 */
export interface OverflowCounterIdentity {
    providerId?: string
    modelId?: string
    anthropicTokenFactor?: number
}

/**
 * CP-ctx-058 §5.3 step 2 — **P**, the body profile one projection transaction is denominated in.
 *
 * STRUCTURAL, for the same reason `OverflowCounterIdentity` above is, and it is the reason the
 * plan named this shape rather than a re-export: `OrdinaryBodyCounterDescriptor` lives in
 * `accounting/ordinary-body-counter`, and this barrel is imported by `token-utils`, so pulling the
 * accounting module in here closes a runtime cycle. The two agree by shape, and
 * `registry.resolveDescriptor` accepts this directly.
 */
export interface OverflowProjectionProfile {
    profileId: string
    algorithmRevision: string
    assetId: string
}

/**
 * Where this transaction's basis came from (§5.3 step 6's origin tag).
 *
 * `legacy-hold` is NOT decoration: §5.2's fourth row retires the ×1.35 addition/removal policy for
 * a resumed pre-058 legacy HOLD specifically, while an *unqualified* Claude route on a fresh
 * selection keeps that factor as its declared incumbent fallback (§5.3 fallback selection). Both
 * states carry the legacy descriptor, so the origin is the only thing that separates them.
 */
export type OverflowProjectionOrigin =
    /** §5.2 row 1 — an admitted provider-measured base. P is **Q**, the outgoing model's profile. */
    | "provider-measured"
    /** §5.2 rows 2-3 — an ordinary-derived estimate. P is **E**, the accepted reading's profile. */
    | "ordinary-epoch"
    | "legacy-hold"
    | "overflow-projection"

/**
 * CP-ctx-058 R11 — how a transaction's currency was OBTAINED.
 *
 * Not decoration, and not the same question as `OverflowProjectionOrigin`. Origin says where the
 * VALUE came from (an ordinary epoch, a provider measurement, a prior projection); this says where
 * the ARITHMETIC came from. The distinction is load-bearing at exactly one place — the executable
 * counter — because a fresh binding's incumbent is whatever the current route declares, while a
 * continuation's is whatever produced the number it is continuing, and those diverge the moment the
 * session changes model.
 */
export type ProjectionCurrencyProvenance = "fresh-from-route" | "continued-from-stored"

/**
 * CP-ctx-058 R11 — THE TRANSACTION'S CURRENCY, AS ONE VALUE.
 *
 * ⚠ THIS TYPE EXISTS BECAUSE THE SAME DEFECT ARRIVED THREE TIMES. The currency was threaded as
 * separate fields — a profile here, a route identity there, a carried kind somewhere else — and
 * every consumer that needed "what arithmetic is this in?" answered it by re-deriving from the
 * ROUTE. Three audit rounds each closed one such site while another still did it: the gate, then
 * the executable counter, then the writeback. One value, built once, read everywhere is the only
 * form in which that class cannot recur.
 *
 * PLAIN DATA, deliberately. `overflowBoundEffects` must stay a plain serializable value (see
 * `OverflowCounterIdentity` above), so this carries the incumbent's KIND rather than its counter;
 * `resolveTransactionCounter` is the one reader that turns a currency into executable arithmetic.
 *
 * The union is the invariant: a qualified profile and a declared incumbent are the only two shapes,
 * and exactly one of them applies. Expressed structurally so `if (!currency.profile)` narrows to a
 * present `incumbentKind` — the compiler enumerates the arms rather than a reviewer.
 */
export type ProjectionCurrency = {
    /**
     * The NORMALIZED arithmetic identity — the single answer to "in which currency is this number?"
     *
     * A qualified profile's id, or a declared incumbent's kind, EXCEPT that `claude2` and any
     * `claude2x1` spelling normalize to the unscaled legacy profile id: a factor of exactly one is
     * unscaled legacy arithmetic (B8), and treating it as a distinct currency would stall queue-first
     * recovery on sessions whose arithmetic actually agrees.
     *
     * Emitted AND parsed by the constructor alone, so what a writeback stores a successor accepts.
     */
    readonly identity: string
    readonly provenance: ProjectionCurrencyProvenance
} & (
    | {
          /** A qualified profile denominates its own transaction, with no multiplier (EP-15). */
          readonly profile: OverflowProjectionProfile
          readonly incumbentKind: null
      }
    | {
          readonly profile: null
          /**
           * The declared incumbent's counter kind — `bytelen`, `o200k`, `claude2`, `claude2x<factor>`.
           * The factor rides IN the kind, which is why kind and factor are one field rather than two
           * that can disagree. Always a kind `overflowCounterForKind` can reconstruct: the
           * constructor validates that on both branches before storing it.
           */
          readonly incumbentKind: string
      }
)

/**
 * CP-ctx-058 §5.3 step 6 / EP-D-ii — the provenance that travels with the VALUE.
 *
 * "Each current/baseline value has one currency, not parallel ordinary/legacy values." This is that
 * one currency, recorded rather than reconstructed — and the reason it can replace a numeric twin
 * is that a successor step's real question is never "what would the old counter have said?" but
 * "may I keep using this number, and what is it denominated in?"
 *
 * ⚠ `origin` REUSES `OverflowProjectionOrigin` deliberately. EP-D-i and EP-D-ii are two LIFETIMES
 * of one provenance concept, not two concepts, and minting a parallel spelling here is how the two
 * would drift into disagreeing about the same value's history. The transient transaction names
 * where a projection STARTED; this names what produced the number now on the state.
 */
export interface ContextCountBasis {
    origin: OverflowProjectionOrigin
    /**
     * What counted this value: a qualified profile id, or a declared fallback's own kind
     * (`bytelen`, `claude2x1.35`) because no profile id names one. `null` only when no counter can
     * be identified at all.
     */
    basisId: string | null
    /** The counted scope — the ordinary epoch this value belongs to (§5.2 row 5). */
    countedScope: string | null
    /**
     * §5.2 row 5 — "reasoning already consumed". Present on an OVERFLOW writeback, whose projected
     * figure already contains the reasoning carry, so a successor cannot add it a second time. Its
     * ABSENCE is meaningful: a value that never went through a writeback has consumed nothing.
     */
    consumedReasoning?: number
    /**
     * §5.4's degradation, CARRIED by derived successors "until an independently valid reading or
     * baseline replaces the value". A degraded number does not become trustworthy because a later
     * step re-derived from it, and that is the precise failure this field exists to prevent.
     */
    degradation: OverflowCountDegradation | null
    /**
     * R2′ — P'S OWN ARITHMETIC IDENTITY, and the reason it cannot be read off `countedScope`.
     *
     * `countedScope` says WHAT was counted — it is the ordinary epoch, and its descriptor is **E's**.
     * This says in WHICH CURRENCY. The two diverge exactly when the projection was denominated in
     * something other than the epoch's profile, which is the normal case for a measured base
     * (P = Q) and for a declared incumbent.
     *
     * Reconstructing P from the scope silently rebuilt E: the audit measured a real **o200k** O
     * value continuing under **Opus**, with or without the epoch cleared, and — because both sides
     * of the comparison then came from the same descriptor — the continued transaction reported
     * `requiresPValuation: false`, so a queue valued in E was admitted against a projection that
     * was not in E.
     *
     * Stored rather than recomputed: for a declared incumbent the identity depends on the outgoing
     * route's kind and factor, so recomputing it later against a changed route answers a different
     * question than "what was this number counted in?".
     */
    projectionIdentity?: string | null
    /**
     * P itself, carried so the continuation can BIND it. The identity above is the authority for
     * comparison; this is the executable descriptor triple that identity names, and it is `null`
     * for a declared incumbent (whose identity is its kind, not a profile).
     */
    projectionProfile?: OverflowProjectionProfile | null
    /**
     * R7 — WHAT O'S COUNTED SCOPE ACTUALLY COVERED, by part.
     *
     * An O value is a TOTAL for the view at its moment: its `postReadingGrowth` term already priced
     * those parts, including any withholding notices the same pass created. A successor must charge
     * everything OUTSIDE this set exactly once, and nothing inside it twice.
     *
     * ⚠ COVERAGE IS PER-PART BECAUSE A MESSAGE INDEX CANNOT EXPRESS IT. Message identity cannot
     * prove a message's parts unchanged: the audit appended a genuinely new tool part to the
     * boundary message and an index-based rule dropped 452 tokens, while making the first new
     * message the walker's own anchor dropped another 455 — the walk excludes `text`/`reasoning`
     * at its anchor index by design, which is correct for a READING anchor (whose own parts are
     * step-start/step-finish) and wrong for a coverage boundary.
     *
     * A message with NO covered part is new and carries the per-message overhead; a message with
     * some covered parts is already accounted and carries only its new parts' content.
     *
     * ⚠ ii-b-2 — IDENTITY ALONE WAS NOT ENOUGH, AND THE GAP WAS MEASURED. A part can stay in the
     * view under a stable id while its PRESENTED FORM changes — management rewrites a body, a
     * compress-induced revision replaces one. Identity-only coverage skipped such a part entirely,
     * so its new mass never entered any projection: a distill growing 2 → 30,011 left base and
     * projection unchanged, omitting 30,009, and a real automatic CI-1 omitted 8. Each covered
     * part therefore carries the form it was priced AT and the price it was given, so a successor
     * can charge `current − priced` for exactly what changed and nothing for what did not.
     */
    coveredParts?: CoveredProjectionPart[] | null
}

/**
 * One part inside a written O value: what it was, and what it cost.
 *
 * `tokens` and `mediaTokens` are denominated in the TRANSACTION'S currency (P) at the writeback —
 * including for parts that sit inside the opaque provider base, which were never individually
 * priced by the provider. That is deliberate and is §5.2 row 1's rule rather than a shortcut: the
 * successor uses these only to form a CHANGE term (`current − priced`) for material that actually
 * changed, so the provider's total is never retokenized or multiplied. A P-denominated reference
 * on both sides of that subtraction is precisely what makes the difference meaningful.
 *
 * `null` amounts mean the writeback's own count FAILED for this part (§5.4). They are not zero: a
 * successor that cannot subtract a real price must charge the complete presented AFTER body
 * instead, which §5.4's growth row already requires of a failed before/after calculation.
 */
export interface CoveredProjectionPart {
    readonly id: string
    /** `presentedFormIdentity(kind, texts)` — the same identity the informational basis uses. */
    readonly formId: string
    /** Counted tokens in P; `null` when the writeback's count failed. */
    readonly tokens: number | null
    /** The heuristic image-media allowance in P; `null` when the writeback's count failed. */
    readonly mediaTokens: number | null
}

/**
 * §5.4's degradation record: what degraded, from which P, and what was dropped.
 *
 * Accumulated ON the transaction during the step rather than returned, because the failures happen
 * inside counting helpers several frames below the site that reports. `status` is the label §5.4
 * mandates (`bytelen-degraded-from-<profileId>`); `terms` names the affected terms; and dropped
 * candidates are kept SEPARATE from degraded terms because they are different §5.4 rows with
 * different consequences — a dropped candidate is credited zero, a degraded term is over-charged.
 */
export interface OverflowCountDegradation {
    status: string
    profileId: string | null
    terms: string[]
    droppedCandidates: string[]
}

/**
 * CP-ctx-058 §5.3 step 2 — THE LINEAGE-BOUND PROJECTION CONTEXT (EP-D-i).
 *
 * One transform, one currency. Before this existed, `getProjectionBase` took the legacy Claude-2
 * twin for a `derived` base while every local term — growth, suppression, candidates, reach — was
 * denominated in the overflow counter, so the projection subtracted a figure in one basis from a
 * figure in another: "an upper bound minus an upper bound is not an upper bound."
 *
 * TRANSIENT (EP-D-i). Per-transform, discarded with the step, never persisted — verified against
 * `persistence.ts`'s field-by-field allowlist, `migration.ts` and `fork.ts`, with
 * `ordinaryCounterEpoch` as the positive control that the search could find a field at all. The
 * counterpart lifetime — provenance that must travel with the VALUE across transforms (EP-D-ii) —
 * is a different home and is NOT this field.
 */
export interface OverflowProjectionTransaction {
    /**
     * P. `null` means this transaction takes the DECLARED INCUMBENT overflow fallback
     * (`resolveOverflowTokenCounter` over `identity`) — which is the honest answer for an
     * unqualified route, not a missing value. §5.3: "Unqualified/unavailable routes retain
     * declared per-job incumbent fallback until qualification."
     *
     * R11 - P NOW LIVES ON `currency`, which carries the incumbent's kind beside it. The two were
     * separate fields, and every consumer that needed "which arithmetic is this?" re-derived the
     * incumbent half FROM THE ROUTE; three audit rounds each closed one such site while another
     * still did it. `currency.profile` is exactly what this field held; `currency.incumbentKind` is
     * what a `null` here used to leave to a route lookup at each consumer.
     */
    currency: ProjectionCurrency
    /**
     * The route this step is bound to. Still carried - it is the outgoing request's resolved
     * identity, and a FRESH currency is constructed from it - but it is no longer a currency source
     * for any consumer: the constructor reads it once, and `currency` answers every later question.
     */
    identity: OverflowCounterIdentity
    origin: OverflowProjectionOrigin
    /** The OUTGOING request this projection is for — identity and its limits. */
    outgoing: {
        providerId: string | null
        modelId: string | null
        apiModelId: string | null
        inputLimit: number | null
        contextLimit: number | null
    }
    /** The provider reading the base is denominated against, when there is one. */
    reading: ProviderReadingIdentity | null
    /** The counted scope: the ordinary epoch the base belongs to. */
    countedScope: string | null
    /**
     * The transaction base, finalized from the SAME transition that resolved P and before
     * `applyManagement` mutates anything. `null` when no usable count exists (§5.2's last row).
     */
    base: number | null
    degradation: OverflowCountDegradation | null
    /**
     * CP-ctx-058 L5a fixes B1 — **P differs from E**, so the queue's staged effects (which are
     * valued in E) are *unvalued in P*.
     *
     * This is §5.3 step 4's own failure clause reached early rather than a new rule: valuing the
     * queue's certified affected topology in P is L5b's work, and until it exists preflight must
     * NOT auto-apply such a queue — it retains it and continues withholding recovery. Auto-applying
     * would subtract an E-denominated saving from a P-denominated projection, which is the mixed
     * basis §5 exists to close, arriving by a different door.
     *
     * `false` whenever P and E agree, which is the ordinary case; the flag must never disable
     * queue-first recovery for a session whose currencies match.
     */
    requiresPValuation: boolean
    /**
     * CP-ctx-058 L5a fixes 2 — the basis the PROJECTION actually counts through, as an id the
     * first-use ledger can be asked about.
     *
     * Set at counter resolution: a qualified profile's `profileId`, or a declared fallback's own
     * kind (`bytelen`, `claude2x1.35`) because no profile id names one. It exists because the
     * notice gate was testing the ORDINARY selection's fallback id (`legacy-claude2`) against a
     * ledger the projection had marked with `o200k` — a mismatch that silenced every overflow-only
     * disclosure. The gate reads this instead of assuming the two jobs share an id.
     *
     * Recording it is NOT a claim that counting happened; `markingCounter` decides that on use.
     */
    projectionBasisId?: string | null
    /**
     * The transform bound nothing this step, and this record is the PREVIOUS step's.
     *
     * Kept rather than deleted so a consumer can tell "no transaction" from "a transaction that no
     * longer describes this step" — but never read as current. `updateContextUsage` returns on
     * three guards above the binding, and a stale record presented as bound is exactly the
     * misdenomination C-4 and §5.3 step 3 exist to prevent.
     */
    stale?: boolean
    /**
     * R7 — this projection CONTINUES a prior overflow value, and these parts are already inside it.
     *
     * Set only by `applyRetainedOverflowContinuation`, copied from the retained basis. Its presence
     * is what distinguishes "this step continues O" from "this step's own writeback has just set
     * `origin` to overflow-projection", which is why consumers key on this field rather than on
     * `origin`. The growth walk charges every part outside this set exactly once, and charges a
     * part INSIDE it only for what its form has changed by since it was priced (ii-b-2).
     */
    coveredParts?: CoveredProjectionPart[] | null
    /**
     * R8 — E FOR THE GATE: the arithmetic identity that VALUED THE QUEUE.
     *
     * Resolved from the session's **retained ordinary epoch** (unscaled legacy when it names none)
     * by one helper used on both binders, and stored here so the gate never re-derives it from
     * whatever epoch happened to be handed to the builder.
     *
     * ⚠ THE SEPARATION IS THE POINT. The overflow-only binder legitimately passes a SYNTHETIC epoch
     * built from the outgoing model, because that is how a session with no ordinary accounting
     * obtains a P at all. Reusing that value for the gate compared P against itself: the audit
     * measured the ordinary binder reporting `requiresPValuation: true` while overflow-only reported
     * **false** on the identical 56,732 case, with actual E still Opus (physically distinct — 1,799
     * vs 901 on the same text). A queue valued in E was then admitted against a projection that was
     * not in E, on the one path that has no ordinary accounting to correct it.
     */
    gateEpochIdentity?: string
}

/**
 * Discriminated so a message-only v3 baseline exists WITHOUT fabricating a
 * `stepFinishPartId` and without a sentinel string (F-46). Armed pending on v3 restore;
 * validated/converted-or-cleared at the first pre-accounting reconciliation (PA-3).
 */
export type PersistedPostManagementBaseline =
    | {
          kind: "legacy-message"
          anchorMessageId: string
          count: number
          pct: number
          reasoningCarry: number
      }
    | {
          kind: "part-aware-v2"
          anchor: ProviderReadingIdentity
          count: number
          pct: number
          reasoningCarry: number
          debug?: Record<string, unknown>
      }

/**
 * PA-2 — the complete pure pre-accounting transition. It carries EVERY state write that
 * results from an accounting step, so the applier can write the slices verbatim with no
 * provider scan and no phase recomputation.
 *
 * The slice enumeration below is the CP's, re-traced against `updateContextUsage`
 * (`hooks.ts:305-810`) as PA-2 requires, with three corrections:
 *
 *   REMOVED — `capacityManagementOccurred`: not an accounting-mutated field. Since CP-036 it
 *     is reset-eligibility EVIDENCE recorded at the apply boundary — the persisted candidate
 *     in `tools/execute.ts`, and live at the v2 floor's tier-zero adoption (`host/v2/floor.ts`;
 *     it was `hooks.ts`'s `applyQueueOnOverflowPreflight` until that v1 tier zero was removed
 *     from the 3.x line). (It was exit-lifecycle state in `inject.ts` until CP-036 removed that
 *     assignment; R-3/R-4/R-15.)
 *     The exclusion rests on applier-ownership ALONE: an applier owning it would clobber the
 *     evidence gating reset eligibility. Note the original premise — "zero occurrences in
 *     `hooks.ts`" — is no longer true and must not be used to re-derive this row.
 *   REMOVED — `postManagementBaselineNeedsValidation`: not an accounting-mutated field. It is
 *     armed at restore and consumed/cleared by the first-use validation in
 *     `post-management-baseline.ts:91`, as PA-3 specifies. Since CP-036 §6.3 a second writer
 *     exists — the first reset apply releases the held pre-reset baseline's validation flag
 *     (v1's `applyQueueOnOverflowPreflight` in `hooks.ts` did so on its path until it was
 *     removed from the 3.x line, and `hooks.ts`'s `applyCurrencyMetadataOnly` still clears the
 *     flag) — so the original premise, "never assigned in `hooks.ts`", is still untrue and
 *     must not be used to re-derive this row. Like the row above, the exclusion rests on
 *     applier-ownership ALONE.
 *   ADDED — `lastTokenCountProvenance`: written by `setContextCount` on both the baseline
 *     and clean paths, but absent from PA-2's `Pick`. PA-2 directs implementation to
 *     "extend these records if source shows any additional accounting-mutated field".
 *
 * `application.class` is `durable` iff the transition changes persisted authority;
 * otherwise the same transition is a local lane swap. It is NOT permission for the pure
 * computation to write state.
 *
 * One structural consequence, from CP-042: an exit result is PROVISIONAL. This transition
 * computes a CANDIDATE phase state; `resolvePostOverflowDisposition` may afterwards
 * recheck PATH A and hold the phase open, so the disposition site is a second, later
 * writer of the same fields.
 */
export interface ContextUsageTransition {
    providerReading: {
        identity: ProviderReadingIdentity
        usage: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number }
        provider: string
        model: string
        /** Where the provider request semantically ended (PA-3's classification input). */
        semanticRequestCutoff: { messageId: string; partId: string }
    } | null
    readingUsable: boolean
    selectedRevisionChanges: Array<{
        callID: string
        from: ToolRepresentation | null
        to: ToolRepresentation | null
        relation: "included-in-reading" | "same-assistant-post-reading" | "post-reading"
    }>
    ordinary: {
        counterId: string
        counterEpoch: string
        readingIdentity: OrdinaryReadingIdentity
        acceptedReadingBinding: AcceptedReadingBinding | null
        epochRelation: OrdinaryEpochRelation
        requestMismatch: boolean
        affectedViewDelta: number
        effectiveCount: number | "unknown"
    }
    overflow: { fullProjectionRequired: boolean; growthCharge: number }
    resultingContextAwareness: {
        /**
         * CORRECTED (Wave-1e-ii): PA-2 enumerated `lastTokenCount`, `lastTokenCountProvenance`
         * and `lastUsagePct` as three loose `Pick` members. That enumeration was pinned before
         * CP-046 made the count/provenance pair a single discriminated datum, so a loose Pick
         * re-opens the closed defect class — it can express `{count: null, provenance:
         * "measured"}`, the exact desync `setContextCount` exists to make unrepresentable.
         * The triple therefore travels as one `ContextCountUpdate`, which the applier hands
         * straight to the sole setter. Pinned by `tests/context-count-provenance.test.ts`.
         */
        count: ContextCountUpdateWithBasis
    } & Pick<
        ContextAwareness,
        | "overflowReasoningCarry"
        | "activated"
        | "criticalActive"
        | "managementPhaseActive"
        | "advisoryShown"
        | "managementPhaseShown"
        | "criticalShown"
        | "postManagementBaseline"
    >
    /** `anchor` is NUMERIC (a token count), not a string. */
    resultingAccumulation: {
        counter: number
        anchor: number | undefined
        needsDerive: boolean
        anchorNeedsReset: boolean
    }
    resultingPhaseState: {
        assessmentCheckpointActive: boolean
        checkpointEpoch: number
        initManagementUsedThisEpoch: boolean
        assessmentStepCounter: number
        assessmentCompletePending: boolean
        phaseReason: PhaseReason
        stepsSinceManagement: number
        turnBoundaryExit: boolean
        /** CP-042 — written when an exit result consumes a boundary (`hooks.ts:692`, `:695`). */
        turnBoundaryGeneration: number | null
        turnBoundaryVoluntary: boolean
        executeCompletedPendingExit: boolean
        cooldownPending: boolean
        /** EXACT typed tier, never a bare number (F-45). */
        lastExitTier: ExitTier
        cliManagementOccurredLastStep: boolean
    }
    application: { class: "local" | "durable"; durableReasons: string[] }
}

// --- §4.12 Init control record (the ONE persisted branch control, QF-3) -----

export interface InitControlRecord {
    /** The Bash tool-call boundary that authored the command. */
    invoker: ToolCallBoundary
    /** Latch value captured BEFORE the command, so cleanup can restore it exactly. */
    preCommandInitManagementUsedThisEpoch: boolean
    checkpointEpoch: number
}

// --- §6.1 Unbound plan and bound commit candidate ---------------------------

export type ProjectionBaseIdentity =
    | { kind: "provider-reading"; reading: ProviderReadingIdentity }
    /** NON-commit base — an unbound plan never carries a CommitBoundary. */
    | { kind: "current-active-view" }

export interface OrdinaryCurrencyEffects {
    counterId: string
    counterEpoch: string
    reading: ProviderReadingIdentity
    finalSignedDelta: number
    baselineDelta: number
    nonnegativeManagedCredit: number
    /** Sums EXACTLY once. */
    perIntent: Record<
        string,
        {
            before: number
            after: number
            credit: number
            removed?: import("../accounting/removal-guard").RemovalComponents
        }
    >
}

export interface OverflowCurrencyEffects {
    counterId: string
    provider: string
    model: string
    tokenizer: string
    projectionBase: ProjectionBaseIdentity
    preReadingDelta: number
    postReadingDelta: number
    conservativeGrowthCharge: number
    provenRemovalCredit: number
    perIntent: Record<string, { preReading: number; postReading: number; provenCredit: number }>
}

/**
 * The application arithmetic the OVERFLOW-PREFLIGHT path applies, partitioned by the
 * MANAGEMENT ANCHOR.
 *
 * A distinct arm rather than a reading of `ordinaryEffects`, because the values answer
 * genuinely different questions. `ordinaryEffects` partitions nothing — it carries one
 * signed total — and bind's `overflowEffects` partitions by the provider READING, which is a
 * third question again (§6.1: pre/post-reading attribution). **The management-anchor split
 * lives only here**, which is why preflight cannot substitute either of the others.
 *
 * ⚠ CP-ctx-058 §5.3 step 5 / §6 row 8 — THE REPRESENTATION IS NOW DISCRIMINATED, and on the
 * bound path it is `bound-real`. Preflight used to consume V2, the staged-PLACEHOLDER
 * arithmetic: for one counted compress with removed mass `r`, staged placeholder summary `p`
 * and real summary `s`, it applied `r - p` while the commit actually cost `r - s`. Bind was
 * already handed a real-summary callback (`countSummaryTokens`) and already computed the
 * corrected per-intent values — CP §6 row 8's complaint is exactly that preflight "keeps an
 * unused actual-summary callback beside prepared placeholder credit". It now consumes the
 * correction, applied to the anchor side each intent belongs to, so `totalDelta` here equals
 * `ordinaryEffects.finalSignedDelta` by construction rather than by coincidence.
 *
 * The first two values are the codebase's one vocabulary for "plan" versus "committed bytes".
 * They formerly also spelled `LegacyPathEffects.representation`; L6b retired that record with the
 * twin, and the vocabulary is now single-homed here.
 *
 * ⚠ THE THIRD VALUE CORRECTS A CLAIM THIS DOCBLOCK USED TO MAKE. It read: "`staged-placeholder`
 * remains reachable and remains TRUTHFUL on the DEGRADED (unbound) route … a batch that never
 * bound a commit has no real summary to be denominated against". The premise is false. A
 * degraded batch DOES commit real summary bytes — `buildDegradedRecords` reads
 * `candidate.compressSummaries`, which `computeQueueApplication` built with the REAL allocated
 * block ID — so it stored `s` while consuming `r - p`. What degraded mode lacks is a bound
 * commit, not a real summary. `degraded-real-summary` is that route denominated in the bytes it
 * actually stored; `staged-placeholder` now means only what it says — nothing corrected it —
 * and survives as the honest label when the correction itself cannot be counted (§5.4: no number
 * from X reported solely as Y). §5.5's "distinct planned/bound-real representation scopes" is
 * preserved by keeping every form, each where it is true, with the discriminator naming which.
 *
 * It is sealed because it is APPLIED. The bound digest previously covered V1, the overflow arm
 * and V3 only, so perturbing the carried placeholder `p` moved the applied preflight legacy
 * base while every hashed arm stayed put — two candidates with different applied arithmetic
 * could share one bound identity (Gate C B2a). The seal's PURPOSE survives this change and its
 * discriminator moves with it: what is applied is now the bound-real anchor partition, which no
 * other hashed arm carries (`ordinaryEffects` hashes `finalSignedDelta`, never the split).
 */
export interface StagedApplicationEffects {
    readonly representation: "staged-placeholder" | "bound-real" | "degraded-real-summary"
    readonly totalDelta: number
    readonly preAnchorDelta: number
    readonly postAnchorDelta: number
}

/**
 * CP-ctx-058 §5.3 step 4 — what ONE queue application actually does, VALUED ONCE.
 *
 * WHY A RECORD RATHER THAN A CALLBACK PASSED TO EACH INSTALL. `installStagedQueue` runs TWICE per
 * explicit execute — once over the shallow-cloned `projected` state whose bytes `persist` writes
 * (`execute.ts` `projectPostInstallState`), once over live state. While each install held a
 * `RealSummaryValuation`, each invoked it afresh, so the persisted and live denominations were
 * two independent evaluations that agreed only because the counter happened to be deterministic.
 * Measured: a counter failing on exactly one of the two invocations produced a persisted legacy
 * base of 19,485 against a live 19,486, and reversing WHICH invocation failed reversed which side
 * was wrong. One record, computed before either install and read by both, makes the agreement
 * structural. `installStagedQueue` no longer takes a valuation AT ALL — the datum that enabled the
 * second evaluation is absent from the parameter list rather than guarded by a comment.
 *
 * ONE CREDIT RULE, NOT TWO. A superseded note here and at `installQueueApplication` claimed the
 * routes credited under "different RULES" — that `creditedTokens` was "the raw sum of every staged
 * `max(0, plannedDelta)`" while the bound arm applied a zero-credit rule to a subsumed intent.
 * FALSE, and measured false: `computeQueueApplication` accumulates `creditedTokens` from
 * `countedContributions` (`creditedTokens += Math.max(0, ordinaryDelta)` where `ordinaryDelta` is
 * the COUNTED contribution), which is the very producer `compileQueue` reads for
 * `nonnegativeManagedCredit`. A covered prune measured staged saving 307 and counted contribution
 * 0 on BOTH sides. The real divergence was never the rule: it was that only the bound side
 * rebuilt a compress intent's `after` from the committed summary bytes. Parity is therefore both
 * routes reading ONE record built under the one rule, not a rule change.
 *
 * `perIntentSummaryAfter` carries the committed per-compress `after` for the agent-visible line
 * items, so the degraded route reports the summary it actually stored rather than the placeholder
 * it carried. It is keyed by `seq` for the same reason `preAnchorBySeq` is: the producer already
 * decided it, and a second derivation is free to disagree.
 *
 * ⚠ THE DUAL-CURRENCY ASYMMETRY THIS DOCBLOCK USED TO RECORD IS GONE, RESOLVED RATHER THAN
 * REBALANCED. It read that the deltas were "genuinely dual-currency — overflow preflight applies
 * `legacyPreAnchorDelta` directly" while credit had one ordinary consumer, so a legacy credit
 * would have been a third unread twin. L5b-i(b2-i) recorded that omission as reversing "if L6's
 * twin retirement produces a legacy credit consumer". L6b retired the twin and produced none:
 * preflight now applies the single-currency `preAnchorDelta`, so there are THREE deltas in ONE
 * currency and `credit` is denominated the same way its one consumer
 * (`state.stats.manageTokenCounter`) always was.
 */
export interface AppliedEffectsRecord extends StagedApplicationEffects {
    /** Accepted host products replace, never mutate/reseal, the original bound candidate. */
    readonly acceptedProducts?: Pick<SessionState, "outputAuthority" | "manage" | "accumulationAnchor"> & {
        readonly withholding?: { calls: SessionState["overflowWithheldCallIds"]; outputs: SessionState["overflowWithheldOutputs"];
            keys: SessionState["overflowWithheldRegionKeys"]; regions: SessionState["overflowWithheldRegions"] }
    }
    readonly acceptedStatsEpoch?: string
    readonly acceptedInstallation?: import("../host/v2/accounting-contract").AccountingInstallation
    readonly perIntentBefore?: ReadonlyMap<number, number>
    readonly removalAccounting?: import("../accounting/removal-guard").ScopedRemovalAccounting
    readonly removalGuard?: import("../accounting/removal-guard").RemovalAdjustment
    /** Ordinary lifetime credit, under the ONE rule above. Never the placeholder plan. */
    readonly credit: number
    /** seq → the committed ordinary summary valuation, compress intents only. */
    readonly perIntentSummaryAfter: ReadonlyMap<number, number>
    /**
     * seq → this intent's SIGNED ordinary certified-closure sibling delta (CI-1), compress
     * intents only. Positive is a saving; negative is growth — the induced stub exceeding the
     * body it replaces — which is the one direction the transport floor cannot absorb.
     *
     * Carried BESIDE `perIntentSummaryAfter` rather than folded into it, because the two answer
     * different questions: what this compress's summary cost, and what the siblings it pruned in
     * a RETAINED parent cost. The agent-visible line items need both, so that a row's
     * `before − after` remains its own `plannedDelta` and the rows still sum to the reported
     * total. Folding them would make a growth-heavy closure look like a larger summary.
     *
     * ONE CURRENCY, since L6b. This map formerly said "ORDINARY ONLY", distinguishing itself from
     * a legacy sibling term that reached the deltas without a per-intent reader. That term is
     * retired with the twin: the deltas and this map are now denominated identically, so the
     * qualifier names no remaining distinction.
     */
    readonly perIntentSiblingDelta: ReadonlyMap<number, number>
}

/** No commit boundary; NO blockId — the draft type cannot carry either (F-67). */
export interface BoundaryFreeCompressDraft {
    authoredKey: AuthoredMutationKey
    anchorMessageId: string
    expandedSummaryBody: string
    consumedBlockIds: number[]
    selectedSourceMessageIds: string[]
    removableMessageIds: string[]
    omittedMessageIds: string[]
    retainedMessageIds: string[]
    preserveEvidence: PreserveEvidence[]
    /**
     * CP-ctx-054 Addendum 1 Rev3, Lane 3 (§9.3 item 1) — INERT. Populated by `compileQueue` via
     * the shared `deriveOutputAuthorityCandidate`/`deriveExactCandidateTopologyFromStagedOperation`,
     * for every counted real compress, so the future authority-cutover consumer and tests exercise
     * the SAME derivation compile time sees today rather than a hand-authored stand-in.
     *
     * NEVER READ by `compressDraftFor` just above (which built every OTHER field on this draft
     * from `op.manageableMessageIds`/`op.preserveCallIds`/`parentOf`, not from this field or from
     * `op.outputAuthorityEvidence`); by `bind.ts`'s install/render path (`compressRecords.push`
     * spreads an explicit `topology` object built from `draft.selectedSourceMessageIds` /
     * `.removableMessageIds` / `.omittedMessageIds` / `.retainedMessageIds` / `.preserveEvidence`
     * plus bind's own `inducedOutputIds` computation — never this field); or by
     * `computeBoundFingerprint`'s `completeCompressionTopology` projection, which names ten
     * existing record fields explicitly and does not spread the record or this draft. Verified
     * against source at this Addendum's authorized base; `tests/compile-queue.test.ts`'s
     * discriminating test additionally proves it at the `compileQueue` boundary: varying only
     * this field's inputs changes nothing else in the returned plan.
     *
     * Always populated once `compileQueue` runs on a compress draft (`compileQueue` sets it
     * unconditionally in that branch) — the optional marker exists only because
     * `compressDraftFor` itself has no reason to know about this field and does not set it.
     */
    outputAuthorityCandidate?: CompressOutputAuthorityCandidate
}

/**
 * CP-033 §4.5 — one authored `prune bN` call. No commit boundary and no allocated ID, exactly
 * as its compress sibling above: both arrive only at bind.
 *
 * ONE DRAFT PER CALL, carrying every block that call removed — never one draft per block. The
 * authored unit is the operation the agent staged and undo is per record, so a `prune b1 b2`
 * skipped at replay must restore both; splitting it would let a partial undo produce a state
 * the agent never authored.
 */
export interface BoundaryFreeBlockRemovalDraft {
    authoredKey: AuthoredMutationKey
    blockIds: number[]
}

/**
 * CP-040 §3.5.2 — one authored region mutation, before it has a commit boundary.
 *
 * The sibling of `outputRevisionDrafts`' element, and target-bearing for the identical reason:
 * bind sorts by authored key, one authored key can yield several region revisions (a multi-region
 * prune), and `orderedIntentKeys` is deduplicated — so position cannot recover the target.
 *
 * WHY BOTH THE TRIPLE AND THE STAGED KEY. `target` is the durable identity and is what bind mints
 * the journal key FROM, at `asyncRegionKey`'s one site. `stagedRegionKey` is what the staging tool
 * minted from the same triple at stage time, carried so bind can CROSS-CHECK rather than trust it
 * — the `evidenceTargetAgrees` pattern, and for its reason: two encodings of one identity may
 * never diverge, and if they did, revisions would silently attach to another region. A staged key
 * is also plain `string` while the journal is keyed by branded `AsyncRegionKey`; re-deriving is
 * what earns the brand instead of casting to it.
 */
export interface BoundaryFreeRegionRevisionDraft {
    target: AsyncRegionTarget
    /** `asyncRegionKey(target)` as the staging tool minted it. Cross-checked, never trusted. */
    stagedRegionKey: string
    authoredKey: AuthoredMutationKey
    representation: AsyncRegionRevision["representation"]
    source: AsyncRegionRevision["source"]
}

export interface BoundaryFreeCommitDraft {
    /**
     * Each draft carries BOTH its target `callID` and its `authoredKey`. Both are
     * load-bearing and neither is recoverable from position: bind sorts output drafts
     * alongside compress drafts by authored key (§6.1 step 6), §2.3's journal is keyed by
     * target callID, and one authored key can yield several target revisions (a
     * multi-target prune) while compress records interleave in the same authored order —
     * so `orderedIntentKeys` cannot be zipped back to targets.
     */
    outputRevisionDrafts: Array<{
        callID: string
        authoredKey: AuthoredMutationKey
        representation: ToolRepresentation
        source: "prune" | "extract-distill" | "compress-induced"
    }>
    compressBlockDrafts: BoundaryFreeCompressDraft[]
    /** CP-033 §4.5. Required, not optional: a plan that cannot say "no removals" is a plan a
     *  consumer can read as "removals unknown", and bind must be able to tell those apart. */
    blockRemovalDrafts: BoundaryFreeBlockRemovalDraft[]
    /** CP-040 §3.5.2. Required for the reason the line above gives — "no region work" and
     *  "region work unknown" are different plans, and bind must be able to tell them apart. */
    regionRevisionDrafts: BoundaryFreeRegionRevisionDraft[]
    derivedMarkDrafts?: { toolIds: string[]; messageIds: string[] }
}

/** How one staged intent resolves in the composed plan (CQ-3/CQ-6, §6.2). */
export interface IntentDisposition {
    seq: number
    tool: StagedManagementTool
    disposition: "visible" | "subsumed" | "preserved" | "superseded" | "idempotent" | "rejected"
    /** Present when `disposition === "rejected"`. */
    reason?: OperationRejectReason | "stale-target" | "forbidden" | "overlap"
    targets: string[]
}

export interface PlanError {
    seq?: number
    code: string
    message: string
}

/** Contains NO CommitBoundary field at all. */
export interface UnboundComposedQueuePlan {
    intents: IntentDisposition[]
    ordinaryEffects: OrdinaryCurrencyEffects
    overflowEffects: OverflowCurrencyEffects
    displaySummaries: string[]
    commitDraft: BoundaryFreeCommitDraft
}

/**
 * Three exhaustive representable results. The `{valid:true, empty:true}` variant is the
 * RESTING/CLOSED state (CQ-10): no reading, no effects, no commit draft, no stale
 * authority. Every consumer of `state.composedPlan` MUST switch exhaustively and must
 * never read effects/draft from the empty variant.
 */
export type QueueCompileResult =
    | { valid: true; empty: true; displaySummaries: [] }
    | { valid: true; empty: false; plan: UnboundComposedQueuePlan }
    | { valid: false; errors: PlanError[]; displaySummaries: string[] }

/**
 * The SOLE commit/accounting authority. Built inside the mutation lane at execute or at
 * one overflow application: real block IDs allocated once in authored order, exact
 * summary bytes rebuilt, both currencies recomputed from those bytes, one shared commit
 * boundary attached (CJ-3). Execute result text, stats, sticky baseline, overflow
 * re-projection and persisted records consume THESE effects — never the staged
 * placeholder estimate or a frozen `plannedDelta` (F-68).
 */
export interface BoundCommitCandidate {
    /**
     * G-03 — CP-042's PHASE-LIFECYCLE generation, under its own name.
     *
     * It was called `sourceGeneration` while being assigned `state.managementActivityGeneration`,
     * which quietly made lifecycle evidence wear the plan-generation name. CP-038 §5.3 is
     * explicit that plan generation and `managementActivityGeneration` advance on different
     * events, are consumed by different code, and that "neither substitutes for the other" —
     * so a field whose value is one and whose name reads as the other is the substitution the
     * clause forbids, performed silently.
     *
     * What is captured here is real and useful: it dates the candidate to the phase-lifecycle
     * state it was built from. It is simply not plan identity.
     *
     * **G-03 deferral now DISCHARGED:** true plan identity exists as `planGeneration` below.
     * This field keeps its honest name and its own meaning; the two are captured side by side
     * precisely because neither substitutes for the other.
     */
    managementActivityGeneration: number
    /**
     * §6.1 step (4)'s PLAN identity — `state.planGeneration` as it stood when this candidate
     * was computed (G-03).
     *
     * Captured, not re-checked, for the same reason the second fingerprint comparison is
     * waived (Ruling 3): under DD-61's required half the whole computation runs inside the
     * exclusive section, so nothing can revise the plan between compute and install. It is
     * recorded because the moment any fallible or interleavable step appears between them,
     * the value needed to detect a moved plan must already be in the candidate — and because
     * the bound fingerprint should commit to the plan revision it bound.
     */
    planGeneration: number
    orderedIntentKeys: AuthoredMutationKey[]
    commitBoundary: CommitBoundary
    /** Target-bearing: a bare `ToolRevision[]` cannot say which output it changed. */
    outputRevisions: Array<{ callID: string; revision: ToolRevision }>
    compressRecords: ExactCompressCommitRecordCandidate[]
    /** Whole validated graph, allocated before either persist or local installation. */
    outputAuthority: OutputAuthorityCandidateGraph
    /**
     * CP-033 §4.5 — the block removals this commit writes, as their OWN collection.
     *
     * Separate from `compressRecords` rather than a widened member of it, and the reason is the
     * projection at bind: `completeCompressionTopology` maps full exact-record topology, so a
     * removal joining that collection would emit `undefined` for `anchorMessageId`,
     * `selectedSourceMessageIds`, `storedSummary` and the rest. A projection that silently
     * emits `undefined` is precisely what G-01's by-subtraction typing exists to prevent.
     *
     * (This is the OPPOSITE call from `CurrentRecordTopology`, where a third arm by subtraction
     * was correct. The two digests differ in kind: that one is defined by subtraction, this one
     * by explicit projection, and the honesty of a flat projection comes from mapping one
     * record shape completely.)
     */
    removalRecords: BlockRemovalRecord[]
    /**
     * CP-040 §3.5.2 — the region revisions this commit writes, target-bearing and key-bearing.
     *
     * Their OWN collection, never a widened member of `outputRevisions`, for the reason
     * `removalRecords` records above and one more: `outputRevisions` is keyed by `callID`, and a
     * region has none. Admitting one there would require either a fabricated call ID or a
     * `string` key that means two different things depending on the element — the exact
     * ambiguity the sibling domain exists to avoid.
     *
     * `key` is carried beside `target` because `installBoundCommit` indexes the journal by it and
     * re-deriving at install would be a second mint site for one identity.
     */
    regionRevisions: Array<{
        target: AsyncRegionTarget
        key: AsyncRegionKey
        revision: AsyncRegionRevision
    }>
    /**
     * CP-040 §3.5.1 — the durable target evidence this commit admits, re-derived from the fresh
     * raw bytes bind ran against.
     *
     * An ARRAY rather than the store's `Record` shape, and that is deliberate: the bound
     * fingerprint digests this in authored order, and a `Record`'s iteration order is a property
     * of insertion rather than of the commit. Install folds it into the keyed store.
     */
    regionEvidence: Array<{ key: AsyncRegionKey; evidence: AsyncRegionTargetEvidence }>
    ordinaryEffects: OrdinaryCurrencyEffects
    overflowEffects: OverflowCurrencyEffects
    /** The anchor-partitioned arithmetic overflow preflight applies, sealed because applied. */
    stagedApplicationEffects: StagedApplicationEffects
    /** Over generation/raw identity/intents/real IDs/topology/bytes/effects (§2.15). */
    boundFingerprint: string
    /** Persisted BEFORE the live swap (§4.12, ML-3). */
    candidateState: SessionState
}

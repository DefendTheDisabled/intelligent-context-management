import { deriveOutputAuthorityCandidate } from "./exact-candidate-topology"
// TYPE-ONLY: the import erases, so naming the valuer's contract here creates no runtime
// `lib/state` -> `lib/messages` dependency. The VALUE arrives as a caller-supplied function, on
// `countSummaryTokens`' established precedent and for the same reason.
import type { CertifiedSiblingValuer } from "../messages/certified-closure-valuation"
import { computeCandidateRecordIntegrity } from "./fingerprints"
import { validateOutputAuthorityCandidateGraph } from "./output-authority-candidate-graph"
import type { ExactCompressCommitRecordCandidate } from "./types"
import type {
    ActiveOutput,
    ActiveRepresentationTable,
    AuthoredMutationKey,
    BoundaryFreeRegionRevisionDraft,
    BoundCommitCandidate,
    CommitBoundary,
    CompressJournal,
    CompressJournalRecord,
    ConsumedBlockEvidence,
    ExactCompressCommitRecord,
    BlockCreatingRecord,
    BlockRemovalRecord,
    LegacyCompressRecord,
    OrdinaryCurrencyEffects,
    StagedApplicationEffects,
    OverflowCurrencyEffects,
    ProviderReadingIdentity,
    QueueCompileResult,
    RawMessageIndex,
    RawRequestTailBoundary,
    SessionState,
    StagedOperation,
    ToolCallBoundary,
    ToolRevision,
    UnboundComposedQueuePlan,
    WithParts,
} from "./types"
import type { PreparedQueueApplication, QueueCurrencyIdentity } from "./staged-queue"
import {
    authoredKeyId,
    compareAuthoredKeys,
    compileQueue,
    isBlockPrune,
    isRegionExtractDistill,
    isRegionPrune,
    regionTargetsOf,
} from "./staged-queue"
import { restComposedPlan, storeComposedPlan } from "./composed-plan"
import {
    buildRawMessageIndex,
    commitSurvives,
    resolveTargetIdentity,
} from "../messages/active-representation"
import type { Logger } from "../logger"
import {
    composeCompressionJournal,
    createsBlock,
    legacyOmitFloor,
    replayCompressionJournal,
    validateCompressionGraph,
} from "./compress-journal"
import {
    computeBoundFingerprint,
    computeOrderedPartIdsFingerprint,
    computeRecordIntegrityFingerprint,
    computeStoredSummaryFingerprint,
} from "./fingerprints"
// CP-040 §3.5.2 — the sibling region domain's class home. Value import into `lib/state/*`,
// matching `staged-queue.ts`'s own edge and closing no cycle: `async-task-return.ts` reaches back
// for `WithParts`/`CommitBoundary`/`AuthoredMutationKey` by TYPE ONLY, and its two value imports
// (`state/fingerprints`, `messages/active-representation`) import nothing from this module.
import {
    asyncRegionKey,
    classifyAsyncCallbacks,
    resolveAsyncRegion,
} from "../messages/async-task-return"
import type {
    AsyncRegionKey,
    AsyncRegionRevision,
    AsyncRegionTarget,
    AsyncRegionTargetEvidence,
} from "../messages/async-task-return"
import { membershipFromPersistedMessages } from "../messages/target-classification"
// CP-ctx-056 R-1 — the strict message-ref predicate, reused rather than re-implemented, for the
// refusal-only target label below. `ref-grammar.ts` imports nothing at all, so this edge closes
// no cycle; and reusing the predicate is what keeps the label's spelling rule identical to the
// one that minted the ref the agent actually saw.
import { isMessageRef } from "../ref-grammar"

/**
 * CP-038 §6.1 — **bind**: turn one unbound plan plus one prepared application into the
 * `BoundCommitCandidate` that is the sole commit/accounting authority.
 *
 * Steps (1)–(3) of §6.1's bind sequence do not exist here, and that is the section's own
 * ruling rather than an omission: *"Under DD-61's `required` half alone, steps (1)–(3)
 * collapse: the mutator resolves its authored key, then acquires the exclusive section
 * directly — there is no reservation to take and no sibling barrier to await."* DD-61's
 * unresolved half is excluded from every implementation grant, so no reservation ledger
 * exists to consult.
 *
 * What remains is steps (4)–(11), all pure:
 *
 *   (4) revalidate generation / raw identity, recompute the active closure
 *   (5) resolve CB-3 / CB-4                     — the caller supplies the resolved boundary
 *   (6) sort drafts by authored key
 *   (7) preflight / allocate real IDs           — CJ-2, performed by `prepareStagedQueue`
 *   (8) rebuild exact summary bytes             — real-ID header/body/footer
 *   (9) recompute sets + both currencies
 *  (10) validate topology                       — the ONE CJ-4 validator, binder side
 *  (11) compute fingerprints + attach the shared commit
 *
 * Steps (12) local swap or durable persist→swap and (13) mark settlement are the CALLER's,
 * because they differ by path: the explicit `execute-management` path persists the
 * candidate before installing it (ML-3), while overflow — which §9 rule 7 keeps out of the
 * mutation lane entirely, since its preflight runs in the synchronous region of the
 * message-transform hook — takes §6.1's local-swap branch. Bind itself is identical on
 * both paths, which is what makes CJ-3's "one commit boundary for the whole batch" true
 * for an overflow-applied batch as well as an executed one.
 *
 * NOTE on step (4)'s "revalidate generation". CP-038 §5.3 distinguishes the **plan**
 * generation (bind-time revalidation identity) from CP-042's `managementActivityGeneration`
 * (phase-lifecycle evidence) and says neither substitutes for the other. Under DD-61's
 * required half there is no window to revalidate across: `mutation-lane.ts` records that
 * ML-4's "compute outside the lane" is deliberately NOT adopted, so the whole computation
 * runs inside the exclusive section and the state cannot move underneath it — which is
 * exactly what "removes the need for ML-6's generation check". The generation is therefore
 * CAPTURED into the bound fingerprint (so a candidate can still be proven against the state
 * it was built from) but not re-checked here. Raw identity is genuinely recomputed: the
 * caller passes a fresh index and its ordered message sequence is digested into the
 * fingerprint.
 *
 * F-8 — TWO QUALIFICATIONS on "the state cannot move underneath it", because the sentence
 * above is the whole basis for omitting ML-6 and, stated flat, it would not be earned:
 *
 *   1. It holds *once every mutator routes through the lane*. **That precondition is
 *      DISCHARGED — item 1f landed it.** `lib/ipc-server.ts` now runs every authority
 *      command — `init-management`, `promote`, `reset`, `queue-clear` — inside
 *      `runLocalMutation`, joining `execute.ts`'s `runDurableMutation`. DD-61's own
 *      discriminating interleaving (one assistant message carrying `execute-management`
 *      *and* `Bash("icm-cmd promote …")`) is therefore closed in PRODUCTION, not only in a
 *      fixture that volunteered the discipline. `context-status` is outside the lane
 *      because it mutates nothing.
 *
 *      **TWO residuals, named so this is not read as universal.**
 *
 *      (a) `/icm sweep` (`commands/sweep.ts`, reached from `command.execute.before`) still
 *      mutates and persists outside the lane. Its durable-candidate conversion is §4.14's,
 *      not this wave's, and its mutation region interleaves notification `await`s, so where
 *      the lane boundary belongs there is a real question rather than a wrap. Whether a user
 *      slash command can even fire while a tool executes is UNVERIFIED here — deliberately
 *      not asserted in either direction.
 *
 *      (b) **The STAGING tools** — `prune` / `extract-distill` / `compress` — do not route
 *      through the lane either, which §2.14's mutation-entry-point inventory (row 1, "local
 *      lane; authored key") does not yet record. This one is an EXEMPTION rather than an
 *      omission, and the ground is the lane's own two-component structure: staging performs
 *      no persist — QF-3 keeps the staged queue process-local — so ML-3's
 *      persist-before-install does not apply, and the exclusive section exists *because of*
 *      that persist (see `mutation-lane.ts`'s header), so it does not apply either. The
 *      staged append itself is synchronous and therefore atomic against the event loop by
 *      construction, which is exactly the property the lane was introduced to restore for
 *      mutations that lost it by gaining an `await`.
 *
 *      Its own residual, stated rather than implied: `compress.ts` values asynchronously
 *      BEFORE staging, so a read-modify-write spans an `await`. An `execute-management`
 *      landing inside that window applies and clears the queue, and the compress then stages
 *      an operation computed against pre-execute state. That is ML-6's generation-
 *      revalidation case, which DD-61 holds as `unresolved pending evidence` and excludes
 *      from any grant until a reproduced concurrency failure arrives — so it is deliberately
 *      not closed here, and closing it by holding the lane across the valuation would BE the
 *      excluded work. Note also what does not rescue it: qualification 2's step-model
 *      argument forecloses a TRANSFORM firing during tool execution, whereas this hazard is
 *      tool-vs-tool (parallel calls in one assistant step), so the step model is silent on it.
 *
 *      The honest scope of the discharge is therefore "every mutator that PERSISTS on the
 *      CLI/tool paths"; sweep falls outside it, and staging falls outside its premise.
 *   2. On the OVERFLOW path the load-bearer is not the lane at all: overflow deliberately
 *      stays out of it (§9 rule 7). What actually forecloses interleaving there is
 *      **OpenCode's step model** — no transform can fire during a tool's execution. Worth
 *      naming because nothing else documents it as load-bearing: if a future path ever made
 *      a transform reachable during the persist await, overflow's `installStagedQueue` would
 *      land while execute held a candidate computed from pre-overflow state, and execute's
 *      install would then overwrite `state.outputAuthority` wholesale — dropping
 *      overflow's block and double-counting `manageTokenCounter`. That is precisely the
 *      hazard ML-6 retires.
 */

/**
 * Everything §6.1 binds except `candidateState`, which only the durable path builds.
 *
 * `materializedLegacyRecords` is an empty compatibility carrier, not a current migration path.
 * Every current block already has a record; only the historical decoder bridges old summaries.
 */
export type BoundCommit = Omit<BoundCommitCandidate, "candidateState"> & {
    materializedLegacyRecords: LegacyCompressRecord[]
    /**
     * CP-ctx-058 §5.3 step 4 — seq -> this intent's signed certified-closure sibling delta.
     *
     * ON THE INTERSECTION, NOT ON `BoundCommitCandidate`, and deliberately: the candidate is the
     * shape `computeBoundFingerprint` hashes, and this map is a PRESENTATION carrier for the
     * agent-visible line items, not a term the digest must cover. Its arithmetic already reaches
     * the sealed arms — `ordinaryEffects.perIntent[seq].before` and `stagedApplicationEffects`
     * both carry it — so hashing it again would cover one datum twice. (It formerly also reached
     * `legacyPathEffects`; L6b retired that arm and DID advance the fingerprint domain, but this
     * map stays off the candidate for the presentation-carrier reason above, unchanged.)
     */
    siblingDeltasBySeq: ReadonlyMap<number, number>
}

/**
 * The ONE log signature for an unresolved commit boundary.
 *
 * Single-homed and byte-identical at every site on purpose. This is the observable a field
 * diagnosis or an audit greps for, and the condition is rare by construction, so two
 * near-identical hand-written strings would be two things to discover instead of one.
 * Everything that VARIES travels in the structured detail — `path` names the caller,
 * `disposition` names what was done about it, `reason` names the specific rule that failed —
 * which is what keeps the signature constant across sites whose behaviour differs.
 *
 * The message deliberately asserts no disposition. It used to end *"queue applied without
 * journal records"*, which stopped being true at one of its three sites when RULING 1
 * reverted CB-4 to retain-and-withhold: there, nothing is applied at all. A shared signature
 * may only claim what is shared, and what is shared is exactly the antecedent.
 *
 * The three sites and their dispositions:
 *   · CB-3 unresolved (`execute.ts`)        — `applied-without-records`. A DEGRADE.
 *   · compile-invalid (`bindPreparedQueue`) — `applied-without-records`. A DEGRADE, on
 *     whichever path called it (F-7: this entrance formerly carried its own hand-written
 *     string, so an audit keyed to the constant missed it entirely).
 *   · CB-4 unresolved (v1 `hooks.ts`)       — `retained-and-withheld`. NOT a degrade. That
 *     site was v1's overflow tier zero, removed from the 3.x line; the v2 floor
 *     (`host/v2/floor.ts`) defers on a missing CB-4 tail without this signature.
 *
 * Where it surfaces: WARN in the ICM debug log (`logger.ts` `warn` → `write`, gated by the
 * logger's `enabled` flag, i.e. `debug: true` in `icm.jsonc`). The two DEGRADE sites
 * additionally raise an operator-facing warning through `noteCommitDegraded` below, because
 * a debug-gated signal reaches no one in the default configuration (F-6).
 *
 * Deliberately NOT in the agent-visible result text at any site — but the reason BRANCHES, and
 * one reason for all of them would now be false at one branch. It branches by RENDER AUTHORITY,
 * the same axis the operator warning below distinguishes on:
 *   · at the two DEGRADE sites, for TOOL OUTPUTS — the current graph receives graded
 *     revisions, so the queue applied exactly as the agent asked. Its consequence, that
 *     those compressions are legacy-grade and hence not exact-undoable, is one the agent has no
 *     available action against;
 *   · at the two DEGRADE sites, for a BLOCK PRUNE — it applied NOTHING. The JOURNAL is render
 *     authority for a block, so with no record there is nothing to apply, and CP-033 B-1
 *     withholds the operation whole. Rendering and addressing both read that same graph.
 *     Re-issuing the
 *     prune IS an available action, so the former clause is false here. It is still not
 *     surfaced at this site, and the ground is STRUCTURAL rather than hopeful: the withholding
 *     leaves the block both rendered and addressable, so the condition is discoverable at the
 *     agent's next assessment and reversible by simply re-issuing. The operator warning below
 *     carries the disclosure;
 *   · at CB-4, nothing applied. The queue is retained whole and the agent may execute it
 *     later against a provable tail, so there is no loss to report and nothing to act on.
 *
 * What this block no longer claims, because CP-033 falsified it: that the agent has nothing it
 * could act on in every case. That was the former blanket justification, and a justification
 * outliving its ground is how a stale comment re-licenses a decision nobody re-made.
 */
export const COMMIT_BOUNDARY_UNRESOLVED = "Commit boundary unresolved"

/**
 * F-6 — the operator-facing consequence of a degraded commit.
 *
 * The recorded rationale for keeping the degrade off the agent's result text is right about
 * the AGENT and silent about the OPERATOR, who does have actions: re-run the execute, file
 * the defect, stop relying on undo for this session. And the fact being withheld is exactly
 * the class an operator cannot reconstruct later, because nothing else records it — with
 * `debug: false` the single-homed WARN above produces no output anywhere.
 *
 * The severity ordering was also inverted: a *transient* transport outcome
 * (`prevention-failed` overflow) raised a user-facing warning while a *permanent* capability
 * loss did not.
 *
 * v1 routed it through `pendingUserWarnings` → `sendIgnoredMessage`, user-visible in the TUI
 * and excluded from the model context. ICM 3.x drains it in the request driver's `prepared`
 * hook into the operator warning the overflow warnings use (`host/v2/request-driver.ts`) — still
 * operator-facing with no agent-facing change, which is what F-6 recommends and all it recommends.
 *
 * Two claims of v1's text do not hold on 3.x and are dropped from it; the rest is v1's wording.
 * (1) "not exact-undoable": v1's journal replay keeps a legacy-unanchored record through a revert;
 * on 3.x Core owns record lifetime and is grade-blind, so a degraded product dies with its author
 * row exactly as an exact one does (`tests/host-v2-floor.test.ts` "FLAG C undo"), and "stop relying
 * on undo" is no longer an operator action. (2) "journal records": 3.x keeps no journal; the missing
 * proof is the exact record. Re-pruning a block and reporting the defect remain the actions.
 */
/*
 * CP-033 B-1 — "The queue applied in full" was true until blocks became manageable, and is now
 * false for one operation class. The distinction the text must carry is real rather than
 * pedantic, and it runs along render authority:
 *
 *   · For TOOL OUTPUTS `state.outputAuthority`'s revision journal IS render authority (the v6
 *     flat stores `manage.toolIds`/`extractDistillReplacements` were RETIRED by CP-ctx-054 —
 *     the fields they wrote to no longer exist on SessionState, so there is no second store to
 *     reconcile), so a degraded tool prune or extract-distill genuinely applies — at reduced
 *     fidelity, because no exact record proves it.
 *   · For a COMPRESSED BLOCK the JOURNAL is render authority, so with no record there is
 *     nothing to apply. The block prune is withheld whole (see `installStagedQueue`).
 *
 * Stated STATICALLY rather than parameterized by whether the batch held a block prune: the
 * warning is drained from a plain counter once per transform step, so making it conditional
 * would mean threading a second signal through that counter for a rare operator-facing notice.
 * The conditional phrasing below stays truthful when no block prune was involved, and the
 * per-event `path`/`reason` detail remains in the debug log where it always was.
 */
export const COMMIT_DEGRADED_USER_WARNING =
    "[ICM] A management queue was applied without exact records because its commit " +
    "boundary could not be resolved. Tool-output management applied in full but at legacy " +
    "grade: the compressions it created are legacy-grade for the rest of this session. " +
    "A compressed-block prune, if the queue contained one, did NOT apply — " +
    "a block's removal is carried by its exact record, so with no record the block remains " +
    "present and can be pruned again. See the ICM debug log (`Commit boundary unresolved`) for " +
    "the path and reason."

/**
 * Record a DEGRADE: the batch is applied, but no journal records prove it.
 *
 * Both channels fire from one function so a site cannot take half of the observability by
 * accident — the same reason `settleFailedManagementAttempt` is a function rather than a
 * rule. The CB-4 decline deliberately does NOT call this: it applies nothing, so there is no
 * capability loss to report and raising the operator warning there would be a false positive.
 *
 * The counter is drained once per prepared request (v1: per transform step) into one warning rather than
 * one per event. The consequence is a session-level property, identical for every
 * occurrence, so N identical notices in a step would add noise and no information; the debug
 * log keeps the per-event `path`/`reason` detail.
 */
export function noteCommitDegraded(
    state: Pick<SessionState, "pendingDegradeWarnings">,
    logger: Logger | undefined,
    detail: { path: "execute-management" | "overflow-preflight"; reason: string } & Record<
        string,
        unknown
    >,
): void {
    logger?.warn(COMMIT_BOUNDARY_UNRESOLVED, { disposition: "applied-without-records", ...detail })
    state.pendingDegradeWarnings++
}

/**
 * The address-only active view `compileQueue` needs at commit time.
 *
 * The compiler asks the table exactly one question — `parentOf(callID)`, to map a preserve
 * target onto the parent it retains — and treats `absent` as "no parent", which is what
 * stops a preserve entry claiming a parent outside the selected set.
 *
 * A full `MaterializationSnapshot` is deliberately NOT assembled here. Its `withholdingView`
 * and `nativeCompactionView` have no complete source in current state, so building one would
 * put a surface in the production path that LOOKS authoritative while being partly
 * fabricated — and §15 step 9 ("switch canonical consumers to shared APIs") is where that
 * wiring belongs, with the whole snapshot genuinely available. What this returns is fully
 * faithful for the one question asked: `resolveTargetIdentity` is the same resolver the
 * materializer uses, so a target absent from post-cleanup raw is absent here too, and a
 * resolvable one carries its real address. The overlays it omits (compression, withholding,
 * native compaction) change an output's KIND but never its parent, so they cannot change
 * the compiler's answer.
 */
export function buildCompileAddressView(
    raw: RawMessageIndex,
    callIDs: Iterable<string>,
): ActiveRepresentationTable {
    const table = new Map<string, ActiveOutput>()
    for (const callID of callIDs) {
        if (table.has(callID)) continue
        const identity = resolveTargetIdentity(raw, callID)
        if (identity.kind === "absent") {
            table.set(callID, { kind: "absent", callID, reason: identity.reason })
            continue
        }
        const target = identity.target
        const address = {
            callID: target.callID,
            parentMessageId: target.parentMessageId,
            partId: target.partId,
        }
        table.set(
            callID,
            target.kind === "nonterminal"
                ? { kind: "nonterminal", address, status: target.status }
                : {
                      kind: "raw-terminal",
                      source: "raw",
                      form: target.form,
                      address,
                      canonicalPart: target.rawPart,
                  },
        )
    }
    return table
}

/** Every call ID a staged batch touches, for the address view above. */
export function stagedTargetCallIds(ops: readonly StagedOperation[]): string[] {
    const ids = new Set<string>()
    for (const op of ops) {
        // CP-033 §4.5 — a block prune touches no call ID, so it contributes nothing to the
        // address view. Skipped explicitly rather than by an empty iteration, so the reason is
        // visible where the next reader will ask it.
        if (isBlockPrune(op)) continue
        // CP-040 §3.5.2 — same rule, sibling domain: an async-callback region has NO call ID,
        // so it contributes nothing to a call-ID address view. Synthesizing one to ride this
        // path is exactly what the sibling domain exists to avoid.
        if (isRegionPrune(op) || isRegionExtractDistill(op)) continue
        if (op.tool === "prune") for (const callID of op.callIDs) ids.add(callID)
        else if (op.tool === "extract-distill") ids.add(op.callID)
        else {
            for (const callID of op.manageableToolIds) ids.add(callID)
            for (const callID of op.preserveCallIds) ids.add(callID)
        }
    }
    return [...ids]
}

/**
 * §5.3 row 1 — recompile the live staged queue and store it as `state.composedPlan`.
 *
 * This is the STAGE-TIME half of the plan's life: it runs after staging, after supersession,
 * and after a scoped `queue-clear` that left a remainder. Its product is a preview the agent's
 * surfaces read; it is emphatically NOT commit authority, which is why `bindPreparedQueue`
 * recomputes rather than reading this back (§6.1 step 4 — raw can move between stage and
 * commit).
 *
 * The empty case rests instead of compiling. `compileQueue` would return the same empty-valid
 * variant, but routing through `restComposedPlan` keeps ONE definition of the resting value,
 * so the totality rule cannot drift between the two paths that produce it.
 *
 * Homed here rather than beside `stageOperation` because it needs `buildRawMessageIndex` and
 * `buildCompileAddressView`, and `bind.ts` already imports `staged-queue` — putting it there
 * would close an import cycle. Callers pass `currency` for the same reason `bindPreparedQueue`
 * takes its token counter as a parameter: keeping the state layer free of `token-utils`.
 */
export function recomposeStagedPlan(
    state: SessionState,
    messages: readonly WithParts[],
    currency: QueueCurrencyIdentity,
): QueueCompileResult {
    if (state.stagedOps.length === 0) {
        restComposedPlan(state)
        return state.composedPlan
    }
    const raw = buildRawMessageIndex(messages as WithParts[])
    const view = buildCompileAddressView(raw, stagedTargetCallIds(state.stagedOps))
    const result = compileQueue(messages, view, state.stagedOps, currency)
    storeComposedPlan(state, result)
    return result
}

/**
 * CB-3 — the explicit `execute-management` commit boundary.
 *
 * The authored key already IS the resolved unique part: `resolveAuthoredKey` scans within
 * `toolCtx.messageID`, narrows by the invocation's runtime `callID` when supplied, otherwise
 * uses the name-only fallback, and fails closed when the applicable scan has 0 or ≥2 candidates.
 * Deriving the boundary from the key rather than re-scanning keeps one resolver, so the commit
 * and the authored position can never disagree about which part authored the mutation.
 */
export function toolCallBoundaryFromKey(key: AuthoredMutationKey): ToolCallBoundary {
    return { kind: "tool-call", messageId: key.messageId, partId: key.partId, callId: key.callId }
}

/**
 * CB-4 — the exact raw request-tail boundary for an overflow autoapply.
 *
 * "Newest raw message by verified `(time.created,id)`/API chronology, its actual last part,
 * that part's index, and a fingerprint of the ordered raw part IDs through that tail."
 * Returns null when no exact message+part boundary can be proven, which CB-4 requires to
 * mean *do not autoapply* — retain the queue and withhold.
 */
export function resolveRequestTailBoundary(
    messages: readonly WithParts[],
): RawRequestTailBoundary | null {
    let newest: WithParts | null = null
    for (const msg of messages) {
        if (!msg?.info?.id) continue
        if (newest === null) {
            newest = msg
            continue
        }
        const a = (msg.info as { time?: { created?: number } }).time?.created ?? 0
        const b = (newest.info as { time?: { created?: number } }).time?.created ?? 0
        if (a > b || (a === b && msg.info.id > newest.info.id)) newest = msg
    }
    if (newest === null) return null

    const parts = Array.isArray(newest.parts) ? newest.parts : []
    const partIds: string[] = []
    for (const part of parts) {
        const id = (part as { id?: string })?.id
        if (typeof id !== "string" || !id) return null // an unidentifiable part makes the sequence unprovable
        partIds.push(id)
    }
    if (partIds.length === 0) return null

    return {
        kind: "request-tail",
        messageId: newest.info.id,
        messageCreatedAt: (newest.info as { time?: { created?: number } }).time?.created ?? 0,
        tailPartId: partIds[partIds.length - 1],
        tailPartIndex: partIds.length - 1,
        orderedPartIdsFingerprint: computeOrderedPartIdsFingerprint(partIds),
    }
}

// `composeCompressionJournal` now lives in `compress-journal.ts` (imported above). It is
// journal composition, both the renderer and the commit paths need it, and
// `staged-queue.ts` cannot import it from here without closing a runtime cycle.
//
// `ensureBlocksJournaled` is RETIRED (audit F-21). It re-bridged every active block absent
// from the journal — which `composeCompressionJournal` has already done by the time it ran,
// so its `missing` set was always empty. It read as a second safety net that never fired,
// while describing a protection its caller was actually providing.

export interface BindInput {
    state: SessionState
    /** Fresh post-cleanup raw index for this transform (step 4's raw identity). */
    raw: RawMessageIndex
    /** §6.1 step 7's allocation: `prepareStagedQueue` already allocated every real ID. */
    prepared: PreparedQueueApplication
    /** The recomputed unbound plan for the same staged intents. */
    plan: UnboundComposedQueuePlan
    /** CB-3 for explicit execute, CB-4 for overflow autoapply. Shared by every record (CJ-3). */
    commitBoundary: CommitBoundary
    /**
     * The provider reading this commit is denominated against, from the pre-accounting
     * transition. `null` when no usable reading exists — the pre/post split then attributes
     * everything post-reading, which is the conservative direction.
     */
    reading: ProviderReadingIdentity | null
    /** Values exact bound summary bytes (§6.1 step 9, "recomputed from exact bound bytes"). */
    countSummaryTokens: (storedSummary: string) => number
    /**
     * CP-ctx-058 §5.3 step 4 — value ONE compress intent's certified closure (the CI-1 siblings
     * it prunes in a parent it keeps standing).
     *
     * OPTIONAL IN THE TYPE, FAIL-CLOSED IN THE BODY, and the asymmetry is the point. Making it
     * required would force every direct-bind caller to supply a valuer for a fixture that has no
     * surviving sibling at all — an inert mandatory parameter teaches nothing and gets satisfied
     * with a stub that returns zero, which is precisely the value this term must never take by
     * default. Instead: a batch whose certifier produced at least one `surviving-revision` effect
     * and reached here WITHOUT a valuer throws. The omission is detectable exactly where it would
     * lose a number, and there it is fatal rather than silently zero.
     */
    valueCertifiedSiblings?: CertifiedSiblingValuer
    /**
     * CP-040 §3.5.1 — re-derive one region's durable evidence from the SAME fresh raw this bind
     * runs against, or `null` if the target no longer resolves there.
     *
     * A CALLER-SUPPLIED FUNCTION for `countSummaryTokens`' reason, and REQUIRED for a different
     * one. §6.1 step 4 is explicit that raw can move between stage and commit, so evidence may
     * not be copied forward from the staged record: it would be a stored second authority for
     * bytes the host owns, and §3.5.1's whole integrity contract is that the witness and hash are
     * re-derived from fresh bytes and compared. Required rather than optional because an absent
     * resolver and an unresolvable target are different failures, and a default would silently
     * merge them. Counted region operations now produce region drafts on the live compile path,
     * so the required field makes omission of their fresh-evidence gate unrepresentable.
     */
    resolveRegionEvidence: (target: AsyncRegionTarget) => AsyncRegionTargetEvidence | null
}

/**
 * CP-040 §3.5.2 — the journal key for one region draft, re-derived and cross-checked.
 *
 * The key is MINTED FROM THE DURABLE TRIPLE, at `asyncRegionKey`'s one site, rather than copied
 * from `stagedRegionKey`. Two reasons, and the second is the load-bearing one:
 *
 *  1. `stagedRegionKey` is plain `string` while the journal is keyed by branded `AsyncRegionKey`.
 *     Re-deriving EARNS the brand; copying would have to assert it, and an assertion here is a
 *     promise no code checks.
 *  2. If the two ever disagreed, revisions would attach to a region the agent did not name — and
 *     nothing downstream could detect it, because nothing reads a region key back to compare it
 *     against a target. That is the same undetectable-by-construction shape the wave-end audit
 *     found in `regionGrantKey`. So the disagreement is made a HARD FAILURE at the one place both
 *     values are in hand.
 *
 * This is `evidenceTargetAgrees`' rule applied one layer earlier: two encodings of one identity,
 * kept because they serve different schemas, never permitted to diverge.
 */
function bindRegionKey(draft: BoundaryFreeRegionRevisionDraft): string {
    const derived = asyncRegionKey(draft.target)
    if (derived !== draft.stagedRegionKey) {
        throw new UnboundDraftError(
            `A staged region target's key does not match the key derived from its own durable ` +
                `identity (staged ${JSON.stringify(draft.stagedRegionKey)}, derived ` +
                `${JSON.stringify(derived)}); bind refuses to commit a revision that could ` +
                `attach to a region the agent did not name (§3.5.2).`,
        )
    }
    return derived
}

/** A staged intent reached bind without the authored key §2.14 requires (Strain-1). */
export class UnboundDraftError extends Error {
    constructor(message: string) {
        super(message)
        this.name = "UnboundDraftError"
    }
}

export function bindCommitCandidate(input: BindInput): BoundCommit {
    const { state, raw, prepared, plan, commitBoundary, reading, countSummaryTokens } = input
    // CP-ctx-058 L6b — THE MODERN-BIND LEGACY-COUNTER GUARD IS GONE. It threw "Modern bind
    // requires an independent legacy counter over exact bound bytes" when a plan on a MODERN epoch
    // carried compress drafts without a `countLegacySummaryTokens` callback. Its whole purpose was
    // to stop a modern bind silently reusing the ordinary number under a legacy label (§5.4: no
    // number from X reported solely as Y). There is no legacy label to mislabel, and
    // `countSummaryTokens` is required by the type — so the property is now structural.

    // --- (6) sort drafts by authored key ---------------------------------
    // Output and compress drafts interleave in ONE authored order: §6.1 step 6 sorts
    // "drafts", not "compress drafts", and CJ-1 takes a record's replay position from its
    // authored key. `orderedIntentKeys` is the deduplicated projection of that order.
    const compressDrafts = [...plan.commitDraft.compressBlockDrafts].sort((a, b) =>
        compareAuthoredKeys(a.authoredKey, b.authoredKey),
    )
    const outputDrafts = [...plan.commitDraft.outputRevisionDrafts].sort((a, b) =>
        compareAuthoredKeys(a.authoredKey, b.authoredKey),
    )
    // CP-033 §4.5 — removals sort into the SAME authored order and join `orderedIntentKeys`
    // below. Not cosmetic: that projection is a bound-fingerprint input, so a removal left out
    // of it would let two candidates differing only in an authored removal digest identically —
    // and §6.1 step 6 sorts "drafts", which now means three kinds rather than two.
    const removalDrafts = [...plan.commitDraft.blockRemovalDrafts].sort((a, b) =>
        compareAuthoredKeys(a.authoredKey, b.authoredKey),
    )
    // CP-040 §3.5.2 — region drafts sort into the SAME authored order and join
    // `orderedIntentKeys` below, for the reason the removal note above gives verbatim: that
    // projection is a bound-fingerprint input, so a region revision left out of it would let two
    // candidates differing only in an authored region mutation digest identically. §6.1 step 6
    // sorts "drafts", which now means four kinds rather than three.
    const regionDrafts = [...plan.commitDraft.regionRevisionDrafts].sort((a, b) =>
        compareAuthoredKeys(a.authoredKey, b.authoredKey),
    )
    const orderedIntentKeys: AuthoredMutationKey[] = []
    const seenKeys = new Set<string>()
    for (const draft of [
        ...compressDrafts,
        ...outputDrafts,
        ...removalDrafts,
        ...regionDrafts,
    ].sort((a, b) => compareAuthoredKeys(a.authoredKey, b.authoredKey))) {
        const id = authoredKeyId(draft.authoredKey)
        if (seenKeys.has(id)) continue
        seenKeys.add(id)
        orderedIntentKeys.push(draft.authoredKey)
    }

    // --- (7) the allocation, read back from the prepared candidate --------
    // Real IDs are allocated exactly once, by `prepareStagedQueue`'s CJ-2 preflight. Bind
    // reads them back rather than allocating a second time: two allocators over one
    // counter is precisely the drift §2.15's "established inversion" is made of.
    // CP-037 B-1F — keyed on the EFFECTIVE operations, and this is load-bearing rather than
    // tidiness. `opBySeq` is read back at the exact-record build and again at the overflow
    // pre/post-reading split, where `isAtOrBeforeReading` walks `op.manageableMessageIds`.
    // Keyed on the staged attempt, those consumers would see the operation as staged while the
    // drafts beside them carry the surviving set — the same two-representations-of-one-
    // operation split that made B-1's flat-cache-only exclusion ineffective, reappearing inside
    // bind and landing in the overflow currency the transport floor reads.
    const effectiveOps = prepared.effectiveOps
    const opBySeq = new Map<number, StagedOperation>(effectiveOps.map((op) => [op.seq, op]))
    const seqByKey = new Map<string, number>()
    // The conditional is intentional. `bindPreparedQueue` compiles this SAME `effectiveOps`
    // array and returns on `!compiled.valid` before this function's sole call. `compileQueue`
    // skips subsumed intents before its authored-key gate, so every keyless member reaching
    // here is necessarily subsumed and produces no draft or record. Counted/record-producing
    // members are key-bearing; no key is fabricated for the rest.
    for (const op of effectiveOps) {
        if (op.authoredKey) seqByKey.set(authoredKeyId(op.authoredKey), op.seq)
    }
    const blockIdBySeq = new Map<number, number>()
    const storedSummaryBySeq = new Map<number, string>()
    for (const summary of prepared.candidate.perOpSummaries) {
        if (summary.tool !== "compress" || summary.blockId === undefined) continue
        blockIdBySeq.set(summary.seq, summary.blockId)
    }
    // (8) exact bound bytes: `computeQueueApplication` already rebuilt header+body+footer
    // with the REAL id when it upserted, so the exact bytes are read from that threaded
    // array rather than re-derived — one producer, no chance of a divergent second render.
    for (const summary of prepared.candidate.compressSummaries) {
        for (const [seq, blockId] of blockIdBySeq) {
            if (blockId === summary.blockId) storedSummaryBySeq.set(seq, summary.summary)
        }
    }

    // --- pre-commit derived omit set (step 9's `marginal` subtrahend) -----
    const baseJournal = composeCompressionJournal(state)
    // Every current predecessor already has a graph record, including migrated legacy blocks.
    // The compatibility result carrier stays empty; bind never invents records from scratch.
    // F-20: ONE definition of the floor, shared with the renderer. Bind formerly read
    // `state.legacyCompressedMessageIds`, which is `[]` until the v3→v4 migration, so every
    // already-omitted message counted as newly omitted here while the renderer knew better.
    const legacyFloor = legacyOmitFloor(state)
    const materializedLegacyRecords: LegacyCompressRecord[] = []
    const preCommitOmitted = replayCompressionJournal({
        journal: baseJournal,
        legacyCompressedMessageIds: legacyFloor,
        raw,
        // Pre-commit, the omit floor is what the CURRENT view suppresses; survival filtering
        // is the renderer's job and re-running it here would make `marginal` depend on
        // cleanup state rather than on this commit's own novelty.
        commitSurvives: () => true,
    }).omittedMessageIds

    // CP-033 §4.5 — narrowed to block-CREATING records. This map's only consumer builds
    // `ConsumedBlockEvidence`, whose `producerKind` structurally excludes `block-removal`:
    // a record that renders nothing cannot be consumed. Narrowing here makes that a type fact
    // at the point of construction rather than a runtime assumption downstream, and it is why
    // the evidence build below can read `anchorMessageId`/`storedSummary` unguarded.
    const recordByBlockId = new Map<number, BlockCreatingRecord>(
        baseJournal.filter(createsBlock).map((record) => [record.createdBlockId, record]),
    )

    // --- (9) recompute sets, and (11) build the records -------------------
    const compressRecords: ExactCompressCommitRecordCandidate[] = []
    const inducedRevisions: Array<{ callID: string; authoredKey: AuthoredMutationKey }> = []
    let boundSummaryTokenTotal = 0
    let placeholderSummaryTokenTotal = 0
    /** seq → the compress summary's token count as COMMITTED (real ID), for the per-intent rebuild. */
    const boundSummaryTokensBySeq = new Map<number, number>()
    // CP-ctx-058 §5.3 step 5 — the same real-summary correction the per-intent rebuild applies,
    // accumulated SPLIT BY THE MANAGEMENT ANCHOR so overflow preflight can consume a bound-real
    // partition instead of the staged placeholder one. Accumulated in the loop below rather than
    // in a second pass, so the placeholder values are read exactly once and the correction cannot
    // drift from the totals computed beside it.
    let preAnchorSummaryCorrection = 0
    let postAnchorSummaryCorrection = 0
    // CP-ctx-058 §5.3 step 4 — THE CERTIFIED-CLOSURE SIBLING TERM. Its own accumulators, not
    // folded into the summary correction above, because the two move the same numbers in
    // OPPOSITE directions: a committed summary larger than its placeholder is SUBTRACTED from the
    // deltas, a recovered sibling body is ADDED. One net accumulator would make each term
    // unobservable in the other's presence, and no test could then assert either alone.
    let preAnchorSiblingDelta = 0
    let postAnchorSiblingDelta = 0
    /** seq -> this intent's signed sibling delta, valued ONCE at the membership walk below. */
    const siblingDeltasBySeq = new Map<number, number>()

    for (const draft of compressDrafts) {
        const seq = seqByKey.get(authoredKeyId(draft.authoredKey))
        if (seq === undefined) {
            throw new UnboundDraftError(
                `A compress draft's authored key matches no staged operation; bind cannot ` +
                    `attach its allocated block ID (§6.1 step 7).`,
            )
        }
        const blockId = blockIdBySeq.get(seq)
        const storedSummary = storedSummaryBySeq.get(seq)
        if (blockId === undefined || storedSummary === undefined) {
            throw new UnboundDraftError(
                `Staged compress (seq ${seq}) has no allocated block ID or exact summary bytes; ` +
                    `bind refuses to commit a record it cannot address (CJ-2).`,
            )
        }
        const op = opBySeq.get(seq)

        // CJ-4.2 — `omittedMessageIds` is the stable unique union of DIRECT removals plus
        // omissions INHERITED from consumed blocks. The compiler carries direct removals
        // only; the inheritance is bind's because the journal those blocks live in is only
        // in scope here. A retained parent may not also be omitted: an inherited omission
        // that named one would be a genuine inconsistency (an omitted parent's outputs are
        // bodyless, so it could not have been selected and retained), and it fails closed at
        // step 10 through the same validator the loader runs — not silently dropped.
        const omitted = new Set(draft.omittedMessageIds)
        const consumedBlocks: ConsumedBlockEvidence[] = []
        for (const consumedId of draft.consumedBlockIds) {
            const producer = recordByBlockId.get(consumedId)
            if (!producer) {
                throw new UnboundDraftError(
                    `Staged compress (seq ${seq}) consumes block b${consumedId}, which has no ` +
                        `journal record; the commit graph would be unclosable (CJ-4.4).`,
                )
            }
            consumedBlocks.push({
                blockId: consumedId,
                producerKind: producer.kind,
                anchorMessageId: producer.anchorMessageId,
                storedSummaryFingerprint: computeStoredSummaryFingerprint(producer.storedSummary),
            })
            if (producer.kind === "exact-compress") {
                for (const messageId of producer.omittedMessageIds) omitted.add(messageId)
            }
        }

        // CI-1 — a compress that leaves its parent standing marks the ordinary outputs in
        // that parent, and those marks become journal-backed `compress-induced` revisions
        // rather than flat state. An output in a REMOVABLE parent gets none: it leaves with
        // its parent (§6.2 "subsumed"), so a revision would claim a transition nothing sees.
        if (!op || op.tool !== "compress") throw new UnboundDraftError("Missing compress intent")
        const derived = deriveOutputAuthorityCandidate(raw, op)
        // Surface the constructed diagnostic rather than discarding it. `derived.error.message`
        // is already built through `describeCandidateTopologyFailureReason` — the single
        // reason-to-prose mapping shared by every caller that explains such a failure — so a
        // field-time refusal NAMES the target that stopped it (the preserve or output call ID)
        // instead of reporting only that some topology no longer resolves.
        if (!derived.valid) throw new UnboundDraftError(derived.error.message)
        const exactTopology = derived.topology
        // CP-ctx-058 L10g — THE PRODUCER SIDE OF THE VALIDATOR'S OWN RULE.
        //
        // `deriveOutputAuthorityCandidate` above receives `raw` and the staged op, and nothing
        // else. It classifies every selected output against THIS operation's own `removableSet`
        // (`exact-candidate-topology.ts:156`), which is DIRECT removals only. The record this
        // bind assembles omits more than that: the union completed at `:771` also carries every
        // omission INHERITED from a consumed block. A parent in that gap is invisible to the
        // derivation — so when a currently-protected occurrence keeps it out of
        // `manageableMessageIds`, the view-blind evidence pass mints a `configured-protection`
        // basis for it and its ordinary siblings come back classified `surviving-revision`: an
        // effect claiming a transition inside a message this very record removes from view.
        //
        // `validateExactCompressCommitRecordCandidateTopology` refuses precisely that at
        // `output-authority-candidate-validators.ts:330`, and the whole queue is retained at
        // commit — the expensive failure class, because it strands every unrelated operation
        // staged beside it. The VALIDATOR is right; the producer should never have emitted the
        // effect. So the producer now applies the validator's own predicate, here, against the
        // completed `omitted` set — the one place where the derivation's output and the record's
        // full omission set are both in scope.
        //
        // DROP, NOT RE-LABEL. The only other disposition, `subsumed-by-parent-removal`, is closed
        // to these members by `:302`: it requires the parent to be in `removableMessageIds`, and
        // an inherited-omitted parent never is. There is no third option to weigh.
        //
        // IT COSTS NO CREDIT. The dropped member has no current form — its parent is already in
        // `compressionView.omittedMessageIds`, so `renderActiveOutputForTarget`
        // (`active-representation.ts:449`) resolves it `external-bodyless{compressed-parent}`
        // before and after alike, and L10f's guarded skip prices it at exactly 0. Its mass was
        // credited to the earlier block that removed the parent; crediting it again would
        // double-count. This filter removes an impossible CLAIM, not a quantity.
        //
        // NO MIRROR IS NEEDED IN THE DEGRADED WRITER. It already filters its own effects against
        // the same set — `staged-queue.ts:1789` against `removedParents`, which carries
        // `collectExactAncestryOmissions`'s ids (`:1725`, `:1741`) — and degraded records are
        // `legacy-compress`, which `output-authority-candidate-graph.ts:148` never puts through
        // this validator. MEASURED, not inferred: the L10g probe leaf runs that route green at
        // the pre-fix base and red with `:1789`'s filter removed.
        //
        // THE BIJECTION SURVIVES because both sides drop together: the induced revisions below
        // are written from this same filtered array, so `output-authority-candidate-graph.ts:233`
        // still sees exactly one revision per `surviving-revision` effect. Dropping the effect
        // also stops its parent joining that graph's `held` set (`:247-249`), which can only
        // relieve the `removed`/`held` contradiction check at `:252-254`, never provoke it.
        const outputEffects = exactTopology.outputEffects.filter(
            (effect) =>
                !(effect.disposition === "surviving-revision" && omitted.has(effect.parentMessageId)),
        )
        // CP-ctx-058 §5.3 step 4 — this walk is ALSO the closure's sibling membership: every
        // `surviving-revision` here is an output this commit prunes in a parent it keeps.
        //
        // ⚠ CORRECTED CLAIM. This note used to end "and nothing values it. See the note beside
        // `summaryCorrection` below for why that term is not closed in this landing." Both halves
        // are now false: the term IS valued, here, and the note below no longer defers it.
        for (const effect of outputEffects) {
            if (effect.disposition === "surviving-revision") {
                inducedRevisions.push({ callID: effect.callId, authoredKey: draft.authoredKey })
            }
        }
        // Valued ONCE per intent, from the certifier's own effects — never re-derived, and never
        // defaulted. FAIL CLOSED on an absent valuer rather than crediting zero: a batch that
        // genuinely prunes siblings and cannot price them must retain the queue (the caller's
        // §5.4 disposition), because a silent zero here is the under-statement of what remains
        // that the transport floor cannot absorb.
        const certifiedSiblings = outputEffects.some(
            (effect) => effect.disposition === "surviving-revision",
        )
        if (certifiedSiblings && !input.valueCertifiedSiblings) {
            throw new UnboundDraftError(
                `Staged compress (seq ${seq}) prunes at least one output in a RETAINED parent, ` +
                    `and bind was given no certified-closure valuer; it refuses to commit a ` +
                    `batch whose sibling effects would be credited as zero ` +
                    `(CP-ctx-058 §5.3 step 4).`,
            )
        }
        const siblingDelta = input.valueCertifiedSiblings
            ? input.valueCertifiedSiblings(outputEffects)
            : 0
        siblingDeltasBySeq.set(seq, siblingDelta)

        const marginal = [...omitted].filter((messageId) => !preCommitOmitted.has(messageId))

        // §6.1 "Real-ID effects are authoritative". The staged estimate valued this summary
        // through `PLACEHOLDER_BLOCK_ID_FOR_STAGED_TOKEN_ESTIMATE` (999999, `compress.ts:35`);
        // the committed bytes carry the real ID. Recorded PER INTENT, not only as a running
        // total, because the execute result renders per-operation line items: a corrected
        // grand total sitting over placeholder-valued lines would be internally inconsistent
        // in exactly the surface the agent reads.
        const boundSummaryTokens = countSummaryTokens(storedSummary)
        boundSummaryTokensBySeq.set(seq, boundSummaryTokens)
        boundSummaryTokenTotal += boundSummaryTokens
        // Bound to locals so the placeholder rule has ONE home. It used to be written inline
        // twice, in the two `+=` below; CP-ctx-058 §5.3 step 5 needs the same two values again
        // for the anchor split, and a third and fourth inline copy is how two of them end up
        // disagreeing after an unrelated edit.
        const placeholderSummaryTokens = op?.tool === "compress" ? (op.newSummaryTokens ?? 0) : 0
        placeholderSummaryTokenTotal += placeholderSummaryTokens

        // CP-ctx-058 §5.3 step 5 — place this intent's correction on the anchor side its delta
        // was counted into. FAIL CLOSED on a missing classification rather than choosing a side:
        // the correction's sign decides whether preflight reports the next request as larger or
        // smaller, and a silently misplaced one is a wrong number on the transport floor, which
        // is the one error direction overflow cannot absorb.
        const preAnchorSide = prepared.candidate.preAnchorBySeq.get(seq)
        if (preAnchorSide === undefined) {
            throw new UnboundDraftError(
                `Staged compress (seq ${seq}) has no recorded management-anchor side; bind ` +
                    `refuses to place its real-summary correction (CP-ctx-058 §5.3 step 5).`,
            )
        }
        if (preAnchorSide) {
            preAnchorSummaryCorrection += boundSummaryTokens - placeholderSummaryTokens
            // The closure lands on the SAME side, resolved by the same producer decision. A
            // sibling is pruned by this intent, so it belongs wherever this intent was counted.
            preAnchorSiblingDelta += siblingDelta
        } else {
            postAnchorSummaryCorrection += boundSummaryTokens - placeholderSummaryTokens
            postAnchorSiblingDelta += siblingDelta
        }

        const topology = {
            selectedSourceMessageIds: exactTopology.selectedSourceMessageIds,
            removableMessageIds: exactTopology.removableMessageIds,
            omittedMessageIds: [...omitted],
            retainedMessageIds: exactTopology.retainedMessageIds,
            marginallyNewlyOmittedMessageIds: marginal,
            outputEffects,
            createdBlockId: blockId,
            anchorMessageId: draft.anchorMessageId,
            consumedBlocks,
            preserveEvidence: exactTopology.preserveEvidence,
        }

        compressRecords.push({
            kind: "exact-compress",
            authoredKey: draft.authoredKey,
            ...topology,
            storedSummary,
            commit: commitBoundary,
            // Filled after the bound fingerprint exists — an origin proof naming the
            // candidate cannot be an input to the digest that proves it.
            originProof: { kind: "bound-candidate", originBoundFingerprint: "" },
            forkLineage: [],
            recordIntegrityFingerprint: "",
        })
    }

    // --- (11) block-removal records, in authored order --------------------
    // CP-033 §4.5. One record per authored `prune bN` call, carrying one consumed edge per
    // block it removed — never one record per block. Undo is per record, so a `prune b1 b2`
    // skipped at replay must restore BOTH: that was one act, and splitting it would let a
    // partial undo produce a state the agent never authored. This mirrors compress, where one
    // operation yields one record that may consume several blocks.
    const removalRecords: BlockRemovalRecord[] = []
    for (const draft of removalDrafts) {
        const seq = seqByKey.get(authoredKeyId(draft.authoredKey))
        if (seq === undefined) {
            throw new UnboundDraftError(
                `A block-removal draft's authored key matches no staged operation; bind cannot ` +
                    `attach its allocated block ID (§6.1 step 7).`,
            )
        }
        // Read back, never re-allocated — the same rule the compress branch above obeys, and
        // for the same reason: two allocators over one counter is the drift §2.15 names.
        const createdBlockId = prepared.candidate.removalBlockIdBySeq.get(seq)
        if (createdBlockId === undefined) {
            throw new UnboundDraftError(
                `Staged block prune (seq ${seq}) has no allocated block ID; bind refuses to ` +
                    `commit a record it cannot address or order (CJ-2).`,
            )
        }

        const consumedBlocks: ConsumedBlockEvidence[] = []
        for (const blockId of draft.blockIds) {
            const producer = recordByBlockId.get(blockId)
            if (!producer) {
                throw new UnboundDraftError(
                    `Staged block prune (seq ${seq}) removes block b${blockId}, which has no ` +
                        `journal record; the commit graph would be unclosable (CJ-4.4).`,
                )
            }
            consumedBlocks.push({
                blockId,
                producerKind: producer.kind,
                anchorMessageId: producer.anchorMessageId,
                storedSummaryFingerprint: computeStoredSummaryFingerprint(producer.storedSummary),
            })
        }

        removalRecords.push({
            kind: "block-removal",
            authoredKey: draft.authoredKey,
            createdBlockId,
            consumedBlocks,
            commit: commitBoundary,
            // Filled after the bound fingerprint exists, exactly as above.
            originProof: { kind: "bound-candidate", originBoundFingerprint: "" },
            forkLineage: [],
            recordIntegrityFingerprint: "",
        })
    }

    // --- (11) region revisions and their evidence, in authored order ------
    // CP-040 §3.5.2. One revision per authored target — unlike a block prune, whose single
    // record carries every block it removed. The shapes differ because undo differs: a removal's
    // consumed edges must be restored together or a partial undo yields a state the agent never
    // authored, whereas a region journal is per-region by construction (`AsyncRegionJournal` is
    // keyed by `AsyncRegionKey`), so a multi-region prune is several independent append-only
    // sequences that happen to share one authored key. `orderedIntentKeys` deduplicates that
    // sharing, exactly as it does for a multi-target output prune.
    const regionRevisions: BoundCommitCandidate["regionRevisions"] = []
    const regionEvidence: BoundCommitCandidate["regionEvidence"] = []
    const evidencedRegionKeys = new Set<string>()
    for (const draft of regionDrafts) {
        const key = bindRegionKey(draft)
        // Evidence is re-derived ONCE per region even when several drafts in one batch target it
        // (a prune superseding an extract-distill on the same region, say). The journal is
        // append-only so both revisions land; the durable target evidence is a property of the
        // region, not of any one mutation, and admitting it twice would put two entries in a
        // fingerprint input that must be a set.
        if (!evidencedRegionKeys.has(key)) {
            const evidence = input.resolveRegionEvidence(draft.target)
            if (evidence === null) {
                throw new UnboundDraftError(
                    `Staged region ${draft.representation.kind} targets ` +
                        `${draft.target.region} in ${draft.target.parentMessageId}, which no ` +
                        `longer resolves as a classified async callback in the raw this commit ` +
                        `binds against; bind refuses to write a revision whose target it cannot ` +
                        `evidence (§3.5.1).`,
                )
            }
            // §3.5.1's decoder cross-check, applied at the moment evidence is MINTED rather than
            // only when it is read back: identity and correlation proof are different schemas
            // over the same target and may never diverge. Catching it here means a divergent
            // witness can never reach the store, so the loader's own check never has to fire.
            if (asyncRegionKey(evidence.target) !== key) {
                throw new UnboundDraftError(
                    `Region evidence re-derived for ${draft.target.parentMessageId} identifies a ` +
                        `different target than the draft names; bind fails closed rather than ` +
                        `choosing between two identities (§3.5.1).`,
                )
            }
            // CP-ctx-056 §4.1 (R-1) — the source Task's identifier must be RECORDABLE before
            // this evidence is appended, and the check sits exactly here: after the resolver
            // returned non-null evidence, before that evidence enters the batch.
            //
            // The failure is real and is ICM's own: a finalized Task-start part can carry
            // `callID: ""`, and pairing consumes it through a POSITIONAL fallback
            // (`async-task-return.ts:493,498` key `consumed` on `callId || "@position"`) while
            // `:502` writes the original empty string into the witness. The loader requires a
            // non-empty `sourceTaskCallId` (`migration.ts:383-394`), so without this branch the
            // record is admitted here and refused only at the codec — explicit execute fails at
            // persistence, and healthy overflow, which binds and installs SYNCHRONOUSLY
            // (`hooks.ts:427-454`) without passing the explicit pre-save gate, installs an
            // in-memory record that no later complete save can accept.
            //
            // WHY NOT AT STAGING. The empty identifier is not the agent's input — the agent named
            // a region ref for a callback that genuinely resolves, so there is nothing malformed
            // in the staged operation to reject. A staging check is sound in principle (a source
            // Task's call ID is a static property of a message that already exists, so it would
            // still hold at commit) but it could not REPLACE this one, because overflow never
            // passes through it; and a second validator that must agree with this one is the
            // precise failure class this CP is named for. Reach is source-derived, not an
            // observed field incidence, so one floor is what the case has earned.
            if (
                typeof evidence.witness.sourceTaskCallId !== "string" ||
                evidence.witness.sourceTaskCallId.length === 0
            ) {
                // Derived ONLY on refusal, and only from mappings that already exist. The ref is
                // trusted only when the reciprocal mapping agrees, so a stale or one-sided entry
                // degrades to an honest raw-parent description rather than naming a ref the agent
                // never saw. Nothing is allocated, no message order is scanned, and no durable or
                // draft field is added. Neither form discloses callback content, source prompt,
                // description or summary.
                const rawParent = draft.target.parentMessageId
                const knownRef = state.messageRefs.byRawId.get(rawParent)
                const targetLabel =
                    typeof knownRef === "string" &&
                    isMessageRef(knownRef) &&
                    state.messageRefs.byRef.get(knownRef) === rawParent
                        ? `${knownRef}-${draft.target.region}`
                        : `raw callback ${JSON.stringify(rawParent)} (${draft.target.region})`
                // "no queued management changes" is deliberately narrower than "no changes":
                // overflow may still withhold recoverable output afterwards. "retrying unchanged"
                // describes the retry, not a claim that host data is immutable.
                throw new UnboundDraftError(
                    `Cannot commit the queued task-return operation for ${targetLabel}: its ` +
                        `source Task has no call identifier. No queued management changes were ` +
                        `applied and the queue is retained; retrying unchanged cannot supply ` +
                        `the identifier.`,
                )
            }
            evidencedRegionKeys.add(key)
            regionEvidence.push({ key: key as AsyncRegionKey, evidence })
        }

        const revision: AsyncRegionRevision = {
            representation: draft.representation,
            // CJ-3 — the batch's ONE boundary, shared with every other record above. There is no
            // `AsyncRegionBoundary` and none may be added: `CommitBoundary` adjudicates the
            // authoring save-point, never the managed target's identity (§3.5.2). The drafting
            // spike's hash-as-boundary addition is rejected; `canonicalTextSha256` lives in the
            // evidence minted just above, which is where target integrity belongs.
            commit: commitBoundary,
            authoredKey: draft.authoredKey,
            source: draft.source,
        }
        regionRevisions.push({ target: draft.target, key: key as AsyncRegionKey, revision })
    }

    // --- (9) output revisions, in authored order --------------------------
    const outputRevisions: Array<{ callID: string; revision: ToolRevision }> = [
        ...outputDrafts.map((draft) => ({
            callID: draft.callID,
            revision: {
                representation: draft.representation,
                commit: commitBoundary,
                authoredKey: draft.authoredKey,
                source: draft.source,
            } as ToolRevision,
        })),
        ...inducedRevisions.map(({ callID, authoredKey }) => ({
            callID,
            revision: {
                representation: { kind: "prune" as const },
                commit: commitBoundary,
                authoredKey,
                source: "compress-induced" as const,
            } as ToolRevision,
        })),
    ]

    // --- (9) both currencies, from the exact bound bytes ------------------
    // §6.1: "Real-ID effects are authoritative … never the placeholder estimate." The staged
    // estimate values a summary through `PLACEHOLDER_BLOCK_ID_FOR_STAGED_TOKEN_ESTIMATE`
    // (999999, `compress.ts:35`); the committed bytes carry the real ID, so the correction
    // is the difference between the two renderings and it is applied ONCE, to the plan's
    // signed total.
    // Each compress's signed delta shifts by exactly −(boundAfter − placeholderAfter), so the
    // whole-batch correction is the difference between the two renderings, applied once.
    // CP-ctx-058 §5.3 step 4 — THE CLOSURE'S SECOND TERM, now closed on both routes.
    //
    // `deriveOutputAuthorityCandidate` certifies more than the staged plan enumerates: a compress
    // that preserves one output by compound ref leaves its parent standing and prunes that
    // parent's OTHER outputs (CI-1, just above — every `surviving-revision` effect is one).
    // No staged field values them, so the applied figures used to carry the summary cost alone.
    // The direction is not one-sided: a large sibling's saving was omitted (the batch over-states
    // what remains), and a short sibling's GROWTH was omitted because the induced stub can exceed
    // the body it replaces (measured 1 → 13 ordinary / 1 → 9 legacy), which under-states what
    // remains — the one error direction the transport floor cannot absorb. It scaled with
    // sibling count, and it had been live since CI-1 activated; it was not a CP-058 regression.
    //
    // ⚠ A CORRECTED CLAIM ABOUT THE VALUER. This note used to say the term was buildable because
    // "`token-utils.ts`'s `calculateToolTokenReductions` already values these outputs … and would
    // supply it signed". BOTH halves are false, and acting on them would have produced silent
    // zeros. That function CLAMPS per term (`Math.max(0, …)`), which discards exactly the growth
    // case above; and it SKIPS every bodyless form while still emitting an entry for every
    // requested id, so an already-withheld sibling comes back `{0,0}` with its id present and
    // `id in result` cannot tell "valued at zero" from "not valued". §7.27/§7.28's "free
    // fail-closed gate" finding is wrong as stated: only whole-representation failure is
    // distinguishable there.
    //
    // The valuer is `createCertifiedSiblingValuer` (`../messages/certified-closure-valuation`):
    // certified membership from the producer, ACTUAL presentation through the shared overflow
    // presentation seam, signed, both currencies, fail-closed. It arrives as a caller-supplied
    // function for `countSummaryTokens`' reason.
    const summaryCorrection = boundSummaryTokenTotal - placeholderSummaryTokenTotal
    // Taken as the sum of the two PARTITIONED accumulators rather than a third independent one,
    // so the anchor split and the total cannot disagree by construction — the same discipline
    // §5.3 step 5 already applies to the summary correction below.
    const siblingDeltaTotal = preAnchorSiblingDelta + postAnchorSiblingDelta
    const finalSignedDelta =
        plan.ordinaryEffects.finalSignedDelta - summaryCorrection + siblingDeltaTotal

    // Per-intent is REBUILT rather than corrected in aggregate. A compress intent's `after`
    // IS the summary it leaves behind, so the committed bytes replace the placeholder
    // valuation and the credit follows from them; every other intent passes through
    // untouched, which is what preserves the compiler's `subsumed` zero-credit rule (§6.2 —
    // a swallowed output must not be counted twice). `nonnegativeManagedCredit` is then the
    // sum of the rebuilt credits rather than an aggregate subtraction: summing what the
    // line items actually say cannot drift from them.
    // THE CLOSURE FOLDS INTO `before`, NOT INTO A NEW TERM, and the choice is arithmetic rather
    // than cosmetic. `before` is the mass this intent removes; a sibling body it prunes in a
    // retained parent IS mass it removes, and the induced stub it leaves behind is mass it does
    // not. Their signed difference therefore belongs in `before` measured against the same
    // `after`. Keeping ONE rule — `credit = max(0, before − after)` — is what lets the degraded
    // route reach the identical number by adding the same signed term to its counted
    // contribution, and what keeps a row's `before − after` its own `plannedDelta`. A separate
    // credit-only adjustment would have broken both.
    const ordinaryPerIntent: OrdinaryCurrencyEffects["perIntent"] = {}
    let nonnegativeManagedCredit = 0
    for (const [seqKey, entry] of Object.entries(plan.ordinaryEffects.perIntent)) {
        const boundAfter = boundSummaryTokensBySeq.get(Number(seqKey))
        if (boundAfter === undefined) {
            ordinaryPerIntent[seqKey] = entry
            nonnegativeManagedCredit += entry.credit
            continue
        }
        const before = entry.before + (siblingDeltasBySeq.get(Number(seqKey)) ?? 0)
        const credit = Math.max(0, before - boundAfter)
        ordinaryPerIntent[seqKey] = { ...entry, before, after: boundAfter, credit }
        nonnegativeManagedCredit += credit
    }

    const ordinaryEffects: OrdinaryCurrencyEffects = {
        ...plan.ordinaryEffects,
        reading: reading ?? plan.ordinaryEffects.reading,
        finalSignedDelta,
        baselineDelta: finalSignedDelta,
        nonnegativeManagedCredit,
        perIntent: ordinaryPerIntent,
    }

    // CP-ctx-058 L6b — THE LEGACY PER-INTENT FOLD IS GONE. It was the exact twin of the ordinary
    // fold above, rebuilding each compress intent's `before`/`after`/`credit` in the Claude-2
    // currency so that no legacy number was ever "the ordinary number under a legacy label"
    // (§5.4). That discipline was real, and it retires with the second currency rather than being
    // relaxed: there is now one fold producing one set of per-intent values, and no label it could
    // be misapplied under.

    // Pre/post-reading attribution is a BIND-time property (§6.1): it depends on the exact
    // provider reading this candidate anchors to, which an unbound plan has no commit for.
    // A target at or before the reading's message was already counted in that reading, so
    // removing it reduces the ESTABLISHED base; a target after it reduces projected growth.
    const readingOrdinal =
        reading === null ? -1 : raw.orderedMessageIds.indexOf(reading.messageId)
    const overflowPerIntent: OverflowCurrencyEffects["perIntent"] = {}
    let preReadingDelta = 0
    let postReadingDelta = 0
    for (const [seqKey, entry] of Object.entries(plan.overflowEffects.perIntent)) {
        const op = opBySeq.get(Number(seqKey))
        const total = entry.preReading + entry.postReading
        const preReading =
            readingOrdinal >= 0 && op !== undefined && isAtOrBeforeReading(op, raw, readingOrdinal)
                ? total
                : 0
        const postReading = total - preReading
        overflowPerIntent[seqKey] = { preReading, postReading, provenCredit: entry.provenCredit }
        preReadingDelta += preReading
        postReadingDelta += postReading
    }

    const overflowEffects: OverflowCurrencyEffects = {
        ...plan.overflowEffects,
        projectionBase:
            reading === null
                ? { kind: "current-active-view" }
                : { kind: "provider-reading", reading },
        preReadingDelta,
        postReadingDelta,
        // §9.4's charge answers a LARGER-PREDECESSOR selection — a compression undo that
        // restores source and therefore grows context. Bind never performs an undo: the
        // charge that matters is the one reconciliation binds when a commit stops surviving
        // (§9.3, `overflowBoundEffects`). Zero here is a determination, not a deferral.
        //
        // F-18 — the reason above is narrow ON PURPOSE, replacing a false one. This used to
        // read "bind applies forward operations, so nothing it commits can grow the view."
        // Forward operations CAN grow the view: `plannedDelta` is explicitly SIGNED (savings
        // positive, growth negative), a distillation can exceed the output it replaces, and a
        // growth-heavy queue can raise the projection before ICM re-projects. Forward growth
        // is not uncharged — it rides, signed, in `postReadingDelta` above. What bind does
        // not do is SELECT a larger predecessor, which is the only thing §9.4's charge is
        // about. The distinction matters to whoever implements §15 step 7, because
        // `conservativeGrowthCharge` is the surface that consumes it and a false invariant
        // inherited there would be consumed as a licence.
        conservativeGrowthCharge: 0,
        provenRemovalCredit: nonnegativeManagedCredit,
        perIntent: overflowPerIntent,
    }

    // --- (10) validate topology, binder side ------------------------------
    // The SAME validator the loader runs. A graph that could be written but not read is the
    // failure mode running one function on both sides prevents.
    // Every optional context this validator can use, bind can supply — so the binder side
    // runs the WHOLE CJ-4 contract rather than the record-local subset. `commitSurvives` is
    // the renderer's own predicate: the candidate has to be renderable at the next
    // transform, and deciding "active" any other way here would answer a different question
    // than the one that will actually fail.
    // CP-033 §4.5 — removals join the candidate graph so the SAME validator sees them. Array
    // order is immaterial (replay and validation both sort by `createdBlockId`); what matters
    // is that a removal's forward edge — `edge.blockId < record.createdBlockId` — is satisfied
    // by monotonic allocation, and that a removal consuming a block another record in this same
    // batch also consumes fails CJ-4.4 here rather than at the next load.
    // Whole-graph validation runs below after every new record has its integrity seal.

    // Gate C B2a — the arm overflow preflight APPLIES, carried onto the bound object so the
    // values it applies are the values this candidate is sealed against. Based on
    // `prepared.candidate`, which is the very object `installStagedQueue` consumes:
    // `prepareDegradedCommitCandidate` spreads `prepared` unchanged when a commit exists.
    //
    // The management-anchor partition is what preflight uses, and it lives ONLY here — bind's
    // own `overflowEffects` partitions by the provider READING instead, which answers a
    // different question and must not be substituted; `ordinaryEffects`
    // carries one signed total and no split at all.
    //
    // ⚠ CP-ctx-058 §5.3 step 5 / §6 row 8 — BOUND-REAL, not the staged placeholder.
    //
    // The candidate values every compress summary through
    // `PLACEHOLDER_BLOCK_ID_FOR_STAGED_TOKEN_ESTIMATE`, so for one counted compress with removed
    // mass `r`, placeholder summary `p` and committed summary `s`, preflight used to apply
    // `r - p` for a commit that actually cost `r - s`. Bind was already handed the real-summary
    // callback and already rebuilt its per-intent values from it — CP §6 row 8's complaint is
    // precisely that preflight kept "an unused actual-summary callback beside prepared
    // placeholder credit". The correction is now applied here, on the anchor side each intent
    // was counted into, so the ONE arm both application paths read is denominated in committed
    // bytes.
    //
    // The total is the sum of the two partitioned corrections rather than the independently
    // accumulated `summaryCorrection`, so the split and the total cannot disagree with each
    // other by construction. They are provably the same number — both loops read the same seqs
    // and the same placeholder rule — and `tests/cp058-l5b-bound-real-preflight.test.ts` pins
    // the cross-arm consequence (`totalDelta === ordinaryEffects.finalSignedDelta`) rather than
    // leaving it a coincidence.
    //
    // ⚠ CORRECTED CLAIM. This note used to end "Unbound batches never reach here:
    // `installStagedQueue` falls back to the candidate, whose placeholder figures are the
    // truthful account of what a degraded apply actually did." The first clause is true; the
    // second is FALSE, and it was load-bearing enough to be acted on. A degraded apply stores
    // the REAL summary — `buildDegradedRecords` reads `candidate.compressSummaries`, which
    // `computeQueueApplication` built with the real block ID, not the placeholder — so it
    // commits `s` bytes while consuming `r - p` credit. Degraded mode is not a currency in which
    // placeholders are true; it is the absence of a bound commit. `installStagedQueue` now
    // applies the same real-summary denomination on that path, under its own discriminator.
    // CP-ctx-058 §5.3 step 4 — THE CLOSURE RIDES HERE TOO, on each intent's own anchor side.
    // This is the arm overflow preflight APPLIES, so an unvalued sibling would be a wrong number
    // on the transport floor rather than a reporting blemish: a growth-heavy closure omitted here
    // under-states the next request, which is the one direction overflow cannot absorb.
    // Both terms are present and OPPOSITELY SIGNED — summary correction subtracted, closure
    // added — and both are sealed by `computeBoundFingerprint` immediately below, so a candidate
    // cannot carry applied arithmetic no digest covers (Gate C B2a).
    const stagedApplicationEffects: StagedApplicationEffects = {
        representation: "bound-real",
        totalDelta:
            prepared.candidate.totalDelta -
            (preAnchorSummaryCorrection + postAnchorSummaryCorrection) +
            siblingDeltaTotal,
        preAnchorDelta:
            prepared.candidate.preAnchorDelta - preAnchorSummaryCorrection + preAnchorSiblingDelta,
        postAnchorDelta:
            prepared.candidate.postAnchorDelta -
            postAnchorSummaryCorrection +
            postAnchorSiblingDelta,
    }

    // --- (11) fingerprints + the shared commit ----------------------------
    const boundFingerprint = computeBoundFingerprint({
        managementActivityGeneration: state.managementActivityGeneration,
        planGeneration: state.planGeneration,
        rawIdentity: computeOrderedPartIdsFingerprint(raw.orderedMessageIds),
        commitBoundary,
        orderedIntentKeys,
        // CP-033 §4.5 — removal IDs belong here too. They ARE allocated: a removal takes a real
        // ID from the same monotonic counter, and a field named `allocatedIds` that omits
        // allocated IDs is the quiet kind of false this file's notes keep having to correct.
        // (The value is also carried inside `removals` below; a hash covering a datum twice is
        // harmless, whereas a name that misdescribes its contents is not.)
        allocatedIds: [...compressRecords, ...removalRecords].map((record) => record.createdBlockId),
        outputRevisions,
        // The topology projection, deliberately NOT the record objects: a record carries the
        // origin proof and integrity fingerprint that are DERIVED from this digest, so
        // hashing the records themselves would be circular.
        completeCompressionTopology: compressRecords.map((record) => ({
            createdBlockId: record.createdBlockId,
            anchorMessageId: record.anchorMessageId,
            selectedSourceMessageIds: record.selectedSourceMessageIds,
            removableMessageIds: record.removableMessageIds,
            omittedMessageIds: record.omittedMessageIds,
            retainedMessageIds: record.retainedMessageIds,
            marginallyNewlyOmittedMessageIds: record.marginallyNewlyOmittedMessageIds,
            outputEffects: record.outputEffects,
            consumedBlocks: record.consumedBlocks,
            preserveEvidence: record.preserveEvidence,
        })),
        // CP-033 §4.5 — removals as their OWN projection, for the reason `removalRecords` on
        // `BoundCommitCandidate` records: folding them into the flat topology above would emit
        // `undefined` for every exact-record field a removal does not carry.
        removals: removalRecords.map((record) => ({
            createdBlockId: record.createdBlockId,
            authoredKey: record.authoredKey,
            consumedBlocks: record.consumedBlocks,
        })),
        // CP-040 §3.5.2 — regions as their OWN projection, for the reason `removals` gives.
        //
        // The `commit` is deliberately NOT projected: it is `commitBoundary`, which the digest
        // already covers as its own input, and hashing one datum through two paths adds nothing
        // while inviting a future reader to think the two could differ. What IS covered is
        // everything that distinguishes two candidates: which region, authored by which act, into
        // what representation, and the durable evidence admitted with it. `representation` is
        // included WHOLE rather than by `kind`, so an extract-distill's replacement text is inside
        // the digest — two candidates differing only in the distilled body must not agree.
        regionRevisions: regionRevisions.map((entry) => ({
            key: entry.key,
            authoredKey: entry.revision.authoredKey,
            representation: entry.revision.representation,
            source: entry.revision.source,
        })),
        regionEvidence: regionEvidence.map((entry) => ({
            key: entry.key,
            witness: entry.evidence.witness,
        })),
        exactSummaryBytes: compressRecords.map((record) => record.storedSummary),
        ordinaryEffects,
        overflowEffects,
        stagedApplicationEffects,
    })

    // CP-033 §4.5 — removals seal here too. A record reaching `state.compressJournal` with the
    // empty fingerprints its producer emits is the F-22 defect; the rest-destructuring below
    // needs no change for the new kind, because `CurrentRecordTopology`'s third arm is defined
    // by the same subtraction and `kind` keeps the three spaces from aliasing.
    for (const record of [...compressRecords, ...removalRecords]) {
        record.originProof = { kind: "bound-candidate", originBoundFingerprint: boundFingerprint }
        // G-01 — the projection is taken by SUBTRACTION, never re-enumerated by hand. The
        // hand-written version omitted `authoredKey`, `marginallyNewlyOmittedMessageIds`,
        // `inducedOutputIds` and `storedSummary`, so a changed replay-authoritative summary
        // and changed accounting-owned topology both passed recomputation unchanged. Rest
        // destructuring is what makes that class of omission unrepresentable: the three
        // fields carried beside the topology are named, `recordIntegrityFingerprint` is
        // excluded so the digest stays well-founded, and everything else is in by default.
        if (record.kind === "exact-compress") {
            record.recordIntegrityFingerprint = computeCandidateRecordIntegrity(record)
            continue
        }
        const {
            recordIntegrityFingerprint: _excluded,
            originProof,
            forkLineage,
            commit,
            ...currentTopology
        } = record
        record.recordIntegrityFingerprint = computeRecordIntegrityFingerprint({ originProof, currentTopology, currentCommit: commit, forkLineage })
    }

    const outputAuthority = structuredClone(state.outputAuthority)
    outputAuthority.records.push(...compressRecords, ...removalRecords)
    outputAuthority.nextCompressBlockId = prepared.candidate.nextCompressBlockId
    for (const { callID, revision } of outputRevisions) {
        const stream = outputAuthority.outputs.revisions[callID]
        if (stream) stream.revisions.push(revision)
        else outputAuthority.outputs.revisions[callID] = { renderFrom: 0, revisions: [revision] }
    }
    validateOutputAuthorityCandidateGraph(outputAuthority, raw, {
        rawMode: "historical", bindingCommit: commitBoundary,
        preCommitOmittedMessageIds: preCommitOmitted,
    })

    return {
        outputAuthority,
        managementActivityGeneration: state.managementActivityGeneration,
        planGeneration: state.planGeneration,
        orderedIntentKeys,
        commitBoundary,
        outputRevisions,
        compressRecords,
        removalRecords,
        regionRevisions,
        regionEvidence,
        ordinaryEffects,
        overflowEffects,
        stagedApplicationEffects,
        boundFingerprint,
        materializedLegacyRecords,
        siblingDeltasBySeq,
    }
}

/**
 * The one orchestration both commit paths share: recompute the plan from current state,
 * then bind it (§6.1 step 4, *"recompute the authoritative active closure/plan from current
 * state"*).
 *
 * The plan is RECOMPUTED here rather than read from `state.composedPlan` because step 4
 * says so: a stored plan is a stage-time preview, and between staging and commit the raw
 * conversation can move underneath it. Recomputing is also what lets a stale or orphaned
 * intent fail closed at the commit instead of committing against a view that no longer
 * exists.
 *
 * `null` means "nothing to commit": either the queue compiled empty, or it compiled invalid
 * and the remainder is retained execution-disabled (§6.1's total compiler). Callers still
 * apply the prepared candidate — the flat stores and the derived caches are unchanged by
 * this — they simply commit no journal records, which is the honest outcome when no plan
 * could be bound.
 *
 * Why this is not folded into `applyStagedQueue`: valuing exact bound bytes needs a token
 * counter, and `token-utils` imports the `./state` barrel, which re-exports this module's
 * neighbour `staged-queue`. Importing it there would close a runtime cycle. Keeping the
 * counter a caller-supplied function keeps the state layer free of that dependency, and has
 * the better side effect of making both commit paths bind visibly at their own call sites.
 */
export function bindPreparedQueue(input: {
    state: SessionState
    messages: WithParts[]
    prepared: PreparedQueueApplication
    currency: QueueCurrencyIdentity
    commitBoundary: CommitBoundary
    countSummaryTokens: (storedSummary: string) => number
    /**
     * CP-ctx-058 §5.3 step 4 — CALLER-SUPPLIED, for `countSummaryTokens`' stated reason and one
     * more that is specific to this term: the caller holds ONE valuer for the whole queue
     * application and hands the SAME instance to the degraded arm. Building a second one here
     * would give the two routes two snapshots and two counter pairs — same inputs, so the same
     * answer, but agreement by coincidence rather than by construction. Parity is asserted as an
     * invariant, and this is what makes it one.
     */
    valueCertifiedSiblings?: CertifiedSiblingValuer
    /** Which commit path is binding — travels in the degrade signature's `path` field. */
    path: "execute-management" | "overflow-preflight"
    logger?: Logger
}): BoundCommit | null {
    const { state, messages, prepared, currency, commitBoundary, countSummaryTokens } = input
    // CP-037 B-1F — bind compiles the EFFECTIVE operations, never the staged attempt.
    //
    // This is where B-1's first implementation leaked. `computeQueueApplication` had excluded
    // the now-current message from the candidate's direct omission list, but this function
    // recompiled from the
    // original staged op, `compressDraftFor` copied its unfiltered `manageableMessageIds` into
    // `removable`/`omitted`, and the resulting exact record — which replay treats as authority
    // over the candidate list — put the message straight back. Overflow then removed it later in
    // the same transform, and explicit execute persisted the wrong record through
    // `projectPostInstallState` before removing it on the next replay.
    //
    // Reading `effectiveOps` here is what makes the exclusion reach the authoritative
    // representation, and it corrects the bound currency in the same move: `compileQueue`
    // values every intent from `op.plannedDelta`/`beforeTokensOf(op)`, which
    // `deriveEffectiveOps` has already restated for the surviving set.
    const ops = prepared.effectiveOps
    if (ops.length === 0) return null

    const raw = buildRawMessageIndex(messages)
    const view = buildCompileAddressView(raw, stagedTargetCallIds(ops))
    const compiled = compileQueue(messages, view, ops, currency)

    if (!compiled.valid) {
        // F-7 — the SECOND degrade entrance, and per F-5 possibly the more common one. It
        // formerly logged its own hand-written string, so an audit or field diagnosis keyed
        // to the single-homed constant missed it completely.
        noteCommitDegraded(state, input.logger, {
            path: input.path,
            reason: "the staged queue did not compile at commit (§6.1 total compiler)",
            errors: compiled.errors.map((error) => `${error.code}: ${error.message}`),
        })
        return null
    }
    if (compiled.empty) return null

    // F-5 — the RESOLUTION-SUCCESS observation, and the single highest-value field reading
    // available before merge. CB-3 is the only remaining degrade entrance for boundaries, so
    // if resolution never succeeds in production every commit degrades silently and the CP's
    // central promise never engages. Two preconditions can make that happen and neither is
    // discriminable from the suite, because every fixture supplies the authoring part:
    // `resolveAuthoredKey` needs a part `id` (execute logs its own success line), and compile
    // is invalid unless EVERY counted/record-producing staged op carries its authored key.
    // `opCount` also includes retained subsumed members, so `keyedOps` may truthfully be lower;
    // both are emitted to make that composition visible, not just the fact of success.
    input.logger?.debug("Commit boundary bound", {
        path: input.path,
        boundaryKind: commitBoundary.kind,
        opCount: ops.length,
        keyedOps: ops.reduce((n, op) => n + (op.authoredKey ? 1 : 0), 0),
    })

    return bindCommitCandidate({
        state,
        raw,
        prepared,
        plan: compiled.plan,
        commitBoundary,
        // §9.3's seam: the reading the pre-accounting transition bound for this step, never
        // a fresh backward scan. `null` is a legitimate value — it makes the plan's
        // projection base `current-active-view`, which is the type-level statement that no
        // provider reading anchors this commit.
        reading: state.overflowBoundEffects?.reading ?? null,
        countSummaryTokens,
        valueCertifiedSiblings: input.valueCertifiedSiblings,
        resolveRegionEvidence: regionEvidenceResolver(messages, raw),
    })
}

/**
 * CP-040 §3.5.1 — the region-evidence resolver for one bind, over the SAME `messages`/`raw` the
 * commit is bound against.
 *
 * LAZY, and deliberately so. `classifyAsyncCallbacks` is a pass over every message; a batch with
 * no region drafts must not pay for it. Region-bearing batches invoke the closure, which captures
 * the arrays and classifies on first use.
 *
 * ON THE MEMBERSHIP ARGUMENT, stated as plainly as B2 stated it at the body tools. This is
 * `membershipFromPersistedMessages` over the index bind already built, so at this call site the
 * gate is NON-DISCRIMINATING: `resolveAsyncRegion` looks the parent and part up in that same index
 * before reaching the gate, so it can reject nothing the resolver has not already rejected. It is
 * passed because §3.1.2 rule 2 makes membership a required resolver input and a `() => true` there
 * would be the vacuous gate B1 warned about — this at least asks a real question of a real index.
 *
 * What actually protects this path is that the question does not arise here. A `not-host-recorded`
 * candidate is one an agent could ADDRESS but ICM must not grant over; by the time bind runs, a
 * body tool has already admitted the target against a storage read and staged it. Bind's question
 * is narrower and different: does this target still resolve, in the raw THIS commit binds against?
 * Raw can move between stage and commit (§6.1 step 4), which is exactly why the evidence is
 * re-derived here rather than copied forward — and a target that moved fails as `missing-parent`
 * or `missing-part`, which is the honest reason, not a membership one.
 *
 * The overflow-preflight caller passes the transform view rather than a storage read. That is
 * safe for the reason above, and the reason above is the whole of it: a body tool already
 * admitted this target against a storage read and staged it, and this resolver independently
 * re-checks target and classification against the snapshot it is given.
 *
 * NARROWED (CP-ctx-057 C1.5c). This previously added a second warrant — that
 * `admitStructuralCandidate`'s `<task id=… state=…>` envelope plus a correlated one-to-one Task
 * witness make false admission unreachable. That conjunction is a necessary STRUCTURAL filter,
 * not evidence that the host RECORDED the callback: §3.1.2's membership gate is a separate
 * question with a separate source, and a syntactically valid tag does not answer it. The path
 * was always safe, because admission-against-storage and fresh re-derivation carry it; only the
 * second warrant was unsound, and a later lane reasoning "the envelope proves membership" would
 * have inherited it.
 *
 * NARROWED 2026-08-27 (wave-end audit F-3). This previously said "ICM's own U1/U2 **are** the
 * request-only messages in that array" — a definite form asserting EXHAUSTIVENESS, which the
 * class's own gate documentation denies: `PersistenceMembershipEvidence` describes a request-only
 * message as "one an earlier plugin in the shared-output chain appended, exactly as ICM appends
 * its own", and `target-classification.ts` says the transform array contains request-only
 * messages, "ICM's own included" — a subset, not the set. The path was always safe, for the
 * reason the paragraph above gives: prior admission against storage, plus this resolver's fresh
 * re-derivation of target and classification. A census of who can appear here was never what
 * carried it. Only the stated reason was false, and a future lane reasoning "only U1/U2 can be
 * request-only at this seam" would have inherited it.
 */
export function regionEvidenceResolver(
    messages: readonly WithParts[],
    raw: RawMessageIndex,
): (target: AsyncRegionTarget) => AsyncRegionTargetEvidence | null {
    let classifications: ReturnType<typeof classifyAsyncCallbacks> | null = null
    const membership = membershipFromPersistedMessages(raw)
    return (target) => {
        classifications ??= classifyAsyncCallbacks(messages as WithParts[])
        const resolution = resolveAsyncRegion({
            request: {
                // NOT a `msgNNNN` compound ref. This field feeds diagnostics on an `absent`
                // result, and bind converts every `absent` into a throw, so what belongs here is
                // the DURABLE pair bind is resolving by — never a session-local rendered label,
                // which bind has no business holding (§3.3).
                compoundRef: `${target.parentMessageId}-${target.region}`,
                region: target.region,
            },
            rawMessageId: target.parentMessageId,
            raw,
            classifications,
            membership,
        })
        return resolution.kind === "present" ? resolution.evidence : null
    }
}

/**
 * Whether every message this intent touches sits at or before the provider reading.
 *
 * "Every", not "any": a batch straddling the reading is charged post-reading, which
 * overestimates the projected request rather than under-counting it — §9.4's stated
 * preference. Mirrors `isPreAnchorOperation`'s all-targets rule so the two attributions of
 * the same batch cannot disagree in direction.
 */
function isAtOrBeforeReading(
    op: StagedOperation,
    raw: RawMessageIndex,
    readingOrdinal: number,
): boolean {
    const ordinals: number[] = []
    const pushMessage = (messageId: string | undefined): void => {
        if (!messageId) return
        const index = raw.orderedMessageIds.indexOf(messageId)
        if (index >= 0) ordinals.push(index)
    }
    if (isBlockPrune(op)) {
        // CP-033 §4.5 — the block's anchor is its position, exactly as in
        // `targetPositions`. Both splits must place a block prune the same way, or one
        // batch would be charged pre-reading in one currency and post-reading in the other.
        for (const block of op.blocks) pushMessage(block.anchorMessageId)
    } else if (isRegionPrune(op) || isRegionExtractDistill(op)) {
        // CP-040 §3.5.2 — a region is positioned by its CALLBACK MESSAGE, which it carries
        // directly. The callID lookups below would find nothing for it and leave `ordinals`
        // empty, which this function reads as post-reading — the same systematically-wrong
        // direction CP-033 identified for blocks, and wrong here for the opposite reason: a
        // callback is usually RECENT, so silently defaulting it post-reading happens to agree
        // by luck rather than by evidence. `targetPositions` uses the same field, so the
        // two currencies place a region batch identically.
        for (const target of regionTargetsOf(op)) pushMessage(target.parentMessageId)
    } else if (op.tool === "prune") {
        for (const callID of op.callIDs) pushMessage(raw.toolsByCallId.get(callID)?.parentMessageId)
    } else if (op.tool === "extract-distill") {
        pushMessage(raw.toolsByCallId.get(op.callID)?.parentMessageId)
    } else {
        for (const messageId of op.manageableMessageIds) pushMessage(messageId)
        if (ordinals.length === 0) pushMessage(op.anchorMessageId)
    }
    return ordinals.length > 0 && ordinals.every((index) => index <= readingOrdinal)
}

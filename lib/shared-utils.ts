import { SessionState, WithParts } from "./state"
import type { PluginConfig } from "./config"
import { isIcmTurnBoundaryMessage } from "./messages/utils"

/** A request identity for the DeepSeek family test; `null` when no identity is known. */
export type DeepSeekRouteIdentity = { providerId: string; modelId: string; apiModelId?: string | null } | null

/**
 * DeepSeek-family route (DeepSeek audit F2, v1 655efe00): provider `deepseek`, or a model or API
 * model ID naming DeepSeek, case-insensitive. A non-DeepSeek ID containing "deepseek" costs room,
 * never a request; a custom route that names DeepSeek nowhere is not recognized.
 */
export const isDeepSeekFamilyRoute = (identity: DeepSeekRouteIdentity): boolean => {
    if (!identity) return false
    return identity.providerId.toLowerCase() === "deepseek" ||
        identity.modelId.toLowerCase().includes("deepseek") ||
        (identity.apiModelId ?? "").toLowerCase().includes("deepseek")
}

/** Core's default requested output (`OUTPUT_TOKEN_FALLBACK`), which is also v1's host default. */
export const DEEPSEEK_HOST_DEFAULT_OUTPUT = 32_000
/** Core's primary-request window headroom (`WINDOW_HEADROOM`) in its output fit. */
export const DEEPSEEK_CORE_WINDOW_HEADROOM = 0.01

/**
 * The input room ICM leaves a DeepSeek-family request for its output (ICM 3.x, carrying v1
 * 655efe00/5bc8eb33).
 *
 * DeepSeek rejects a request whose input plus `max_tokens` exceeds the context window (HTTP 400);
 * Anthropic accepts that on Claude 4.5+, so Claude is not narrowed. On OpenCode v2, Core chooses
 * `max_tokens` (`session/model-request.ts` `outputLimit`, d449f7bc):
 *   requested = min(limit.output > 0 ? limit.output : 32_000, 256_000)
 *   room      = floor(context × (1 − 0.01)) − measured − ceil(estimated × 1.15)
 *   maxTokens = min(requested, max(1_024, room))
 * Q-AU (CP-ocp-097 v0.77 §17.36) refits a managed primary request to the owner's projected figure F
 * with nothing estimated: room = floor(0.99 × context) − F.
 *
 * Reserve R = min(output, 32_000) + (context − floor(0.99 × context)), so the boundary
 * B = context − R = floor(0.99 × context) − min(output, 32_000), and at B the refit leaves exactly
 * min(output, 32_000): v1's host default, or the catalog output when that is smaller. Below B it
 * leaves more. At 1,000,000 / output 384,000: R = 42,000, B = 958,000; with the default floor
 * margins (safety 4,000, operational 12,000) the trigger 954,000 leaves 36,000 and the recovery
 * target 942,000 leaves 48,000. The old line (B = 1,000,000) left 6,000 at its 984,000 recovery
 * target and Core's 1,024 minimum at its 996,000 trigger.
 *
 * The output term is the catalog output when it is below 32,000: Core never requests more than the
 * catalog output, so reserving 32,000 there would only cost room. An unknown output (absent or 0)
 * takes Core's 32,000 fallback. This covers Core's DEFAULT request only; a hook or configuration
 * that raises `max_tokens` above it is not covered. Core's own estimate fit (the 15% on growth
 * since its last measured reading) can still leave less than this at the line; that residual is
 * Core's, not this reserve's.
 */
export const deepSeekOutputReserve = (context: number, output: number | undefined): number => {
    const requested = output !== undefined && output > 0 ? output : DEEPSEEK_HOST_DEFAULT_OUTPUT
    return Math.min(requested, DEEPSEEK_HOST_DEFAULT_OUTPUT) +
        (context - Math.floor(context * (1 - DEEPSEEK_CORE_WINDOW_HEADROOM)))
}

/**
 * The DeepSeek request ceiling for THIS request, or null when it does not apply.
 *
 * The serving model governs (CP-ctx-074 N-3): the family test reads `requestContext.servingModel`,
 * set from the same serving resolution as the bound capacity. A switch away from DeepSeek, or a
 * stale `modelLimitsFor` left by a path that did not refresh it, therefore never narrows another
 * model. The API model ID is used only while `modelLimitsFor` describes the serving model. With no
 * serving model (no request seen yet), `modelLimitsFor` is the identity, as on v1. An unknown or
 * non-finite context, or a reserve that leaves nothing, gives null: the base ceiling stands.
 */
export const deepSeekRequestCeiling = (state: SessionState): number | null => {
    const serving = state.requestContext?.servingModel
    const cached = state.modelLimitsFor
    const identity: DeepSeekRouteIdentity = !serving ? cached : {
        providerId: serving.providerID,
        modelId: serving.modelID,
        apiModelId: cached && cached.providerId === serving.providerID && cached.modelId === serving.modelID
            ? cached.apiModelId
            : null,
    }
    if (!isDeepSeekFamilyRoute(identity)) return null
    const context = state.modelContextLimit
    if (context === undefined || !Number.isFinite(context) || context <= 0) return null
    const ceiling = context - deepSeekOutputReserve(context, state.modelOutputLimit)
    return ceiling > 0 ? ceiling : null
}

/**
 * Resolve the denominator/ceiling for the model-facing display percentage and the
 * status-line `limit` label (CP-ICM-displaypct-input-ceiling).
 *
 * Mirrors the OpenCode TUI verbatim (header.tsx:59-63 / sidebar.tsx:59-62):
 *   const ceiling = model.limit.input || model.limit.context
 * Input-limited models (codex/GPT-5.x via OAuth) overflow at the input window
 * (e.g. gpt-5.5: 258,400), NOT the nominal context total (400,000) that bundles the
 * output budget. Dividing by `context` there understates pressure and diverges from
 * the TUI. Absent `modelInputLimit` (Anthropic/Google today) falls through to
 * `modelContextLimit` → current behavior preserved exactly.
 *
 * Guard is truthy + `> 0` (NOT `??`): a zero `limit.input` is schema-legal, and a
 * zero denominator would divide-by-zero (NaN%). This matches the TUI's `||`.
 * Callers always gate on modelContextLimit > 0 before calling, so the `?? 0`
 * (type-completeness only) never reaches a live division.
 *
 * On a DeepSeek-family serving request the ceiling is the lower of that and
 * `deepSeekRequestCeiling` (v1 5bc8eb33): the limit shown, the percentage and, with compaction
 * off, the overflow floor's boundary then agree. On v2 the input limit is always set when the
 * context is known (`bindCapacity`), so the narrowing is a minimum, not v1's no-input-limit
 * fallback. Every other route returns the base value unchanged.
 */
export const getDisplayCeiling = (state: SessionState): number => {
    const base = state.modelInputLimit && state.modelInputLimit > 0
        ? state.modelInputLimit
        : (state.modelContextLimit ?? 0)
    const deepSeek = deepSeekRequestCeiling(state)
    return deepSeek !== null && deepSeek < base ? deepSeek : base
}

/**
 * Resolve the model-facing boundary ICM should protect before the next request is sent.
 * OpenCode treats only `compaction.auto === false` as auto-compaction OFF; undefined/true
 * means auto-compaction is ON, so ICM must stay below usableCapacity in that degraded-safe mode.
 */
export const getEffectiveInputBoundary = (
    state: SessionState,
    config: PluginConfig,
): number | null => {
    const autoCompactionOn = config.compactionAuto !== false
    if (autoCompactionOn) {
        const usable = state.contextAwareness.usableCapacity ?? state.modelContextLimit
        if (!usable || usable <= 0) return null
        const boundary = state.modelInputLimit && state.modelInputLimit > 0
            ? Math.min(usable, state.modelInputLimit)
            : usable
        // A DeepSeek request's boundary never exceeds its output-reserved ceiling here either.
        const deepSeek = deepSeekRequestCeiling(state)
        return deepSeek !== null ? Math.min(boundary, deepSeek) : boundary
    }

    const boundary = getDisplayCeiling(state)
    return boundary > 0 ? boundary : null
}

/** CP-ctx-051 §4.2 — native host compaction only; no ICM omission authority is consulted. */
export const isNativelyCompacted = (state: Pick<SessionState, "lastCompaction"> & Partial<Pick<SessionState, "icmPopulation">>, msg: WithParts): boolean => {
    const population = state.icmPopulation
    if (!population) return msg.info.time.created < state.lastCompaction
    const seq = population.seqByMessageId.get(msg.info.id)
    // Generated summary products have no raw seq; only applicable anchors create them.
    return seq !== undefined && (seq < population.boundary || population.skipped.has(seq))
}

/**
 * CP-ctx-051 §4.2 / COA-2 — full current-model membership.
 *
 * The replay-derived omission set is REQUIRED: no fallback to flat state, an empty set, or a
 * hidden cache can silently answer the journal question on the caller's behalf.
 */
export const isMessageOutsideModelView = (
    state: SessionState,
    msg: WithParts,
    compressionOmittedMessageIds: ReadonlySet<string>,
): boolean =>
    isNativelyCompacted(state, msg) || compressionOmittedMessageIds.has(msg.info.id)

/**
 * Which host prompt may ICM treat as the CURRENT TURN?
 *
 * ROUTED BY CP-040 DR-1 to `isIcmTurnBoundaryMessage`, replacing a negated
 * `isIgnoredUserMessage` test. The old test skipped every all-synthetic message, which is how
 * ICM lost sight of host-produced content it does pay for: async Task callbacks, auto-compaction
 * continuations, command summaries, shell wrappers and plan-exit acceptances are all
 * host-produced and all all-synthetic. The concrete failure was the dormancy bug (§0.3) — a
 * compacted view holding only a host continuation left ICM with no current turn, and it exited
 * before doing anything.
 *
 * WHAT THIS SELECTION DOES **NOT** ESTABLISH, stated because inferring it is the defect CP-040
 * §4.1 repairs: a message being the turn boundary says nothing about whether a human AUTHORED an
 * instruction in it. The three CP-037 current-turn guards need that second question and consume
 * `getInstructionBeingExecuted` instead. A delivered async task return occupies this position
 * and is not an instruction — user ruling 2026-08-26 — so reading turnhood as authorship here
 * would leave the real instruction unprotected. Do not re-narrow this function to serve them:
 * narrowing it globally re-breaks the dormancy fix for its other ~11 consumers.
 *
 * Those consumers want turn-boundary semantics: session/agent/model and tokenizer selection,
 * U1/U2 and compress-summary base capture, Tier-3 sunset timing and per-turn resets, and
 * management-origin attribution.
 */
export const getLastUserMessage = (
    messages: WithParts[],
    startIndex?: number,
): WithParts | null => {
    const start = startIndex ?? messages.length - 1
    for (let i = start; i >= 0; i--) {
        if (isIcmTurnBoundaryMessage(messages[i])) {
            return messages[i]
        }
    }
    return null
}

/**
 * CP-ctx-065 §4.3 (R25-01) — which message lends a compressed block its session, agent and model?
 *
 * The block carrier is a synthetic user message, so it needs those fields from somewhere. Today
 * that is the latest turn-boundary user message at or before the range's first message
 * (`getLastUserMessage(messages, anchorIndex)`), and ranges that have one are UNCHANGED.
 *
 * The new case is a range starting before the session's first user message — SAMS's stored
 * session-start state, an admission notice placed just before that message. There the backward
 * scan finds nothing, and the renderer used to insert no block while still omitting the range,
 * so the compressed messages vanished with no summary. The fallback, in order:
 *
 *   1. the anchor itself, when it is a user-role record carrying the fields — every stored notice
 *      does, because the host copies them onto the record;
 *   2. otherwise the first turn-boundary user message after the anchor.
 *
 * SUPPLYING METADATA IS NOT TURNHOOD. The anchor is never treated as a turn or an instruction
 * here; this helper exists beside `getLastUserMessage` rather than inside it, so turn selection
 * and every other consumer of that function are untouched. The block's carrier is built from
 * explicit fields (`createSyntheticUserMessage`), so it carries no notice marker either.
 */
export const getCompressedBlockMetadataDonor = (
    messages: WithParts[],
    anchorIndex: number,
): WithParts | null => {
    const preceding = getLastUserMessage(messages, anchorIndex)
    if (preceding) return preceding
    const anchor = messages[anchorIndex]
    if (anchor && carriesPromptFields(anchor)) return anchor
    for (let i = anchorIndex + 1; i < messages.length; i++) {
        if (isIcmTurnBoundaryMessage(messages[i])) return messages[i]
    }
    return null
}

/** The four fields the block carrier copies: a user-role record carrying session, agent, model. */
const carriesPromptFields = (message: WithParts): boolean => {
    if (message.info.role !== "user") return false
    const info = message.info as any
    const nonEmpty = (value: unknown): boolean => typeof value === "string" && value.length > 0
    return (
        nonEmpty(info.sessionID) &&
        nonEmpty(info.agent) &&
        !!info.model &&
        nonEmpty(info.model.providerID) &&
        nonEmpty(info.model.modelID)
    )
}

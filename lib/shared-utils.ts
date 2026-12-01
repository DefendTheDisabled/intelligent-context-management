import { SessionState, WithParts } from "./state"
import type { PluginConfig } from "./config"
import { isIcmTurnBoundaryMessage } from "./messages/utils"

/** A request's route identity; `null` when no identity is known. */
export type RouteIdentity = { providerId: string; modelId: string; apiModelId?: string | null } | null

/**
 * DeepSeek-family route (DeepSeek audit F2, v1 655efe00): provider `deepseek`, or a model or API
 * model ID naming DeepSeek, case-insensitive. A non-DeepSeek ID containing "deepseek" costs room,
 * never a request; a custom route that names DeepSeek nowhere is not recognized.
 */
export const isDeepSeekFamilyRoute = (identity: RouteIdentity): boolean => {
    if (!identity) return false
    return identity.providerId.toLowerCase() === "deepseek" ||
        identity.modelId.toLowerCase().includes("deepseek") ||
        (identity.apiModelId ?? "").toLowerCase().includes("deepseek")
}

/**
 * How a route's provider treats input plus `max_tokens` past the context window (CP-ctx-074 R-118):
 * - `lenient`: accepts the request and ends the reply at the window. Claude 4.5 and newer on
 *   `anthropic` (Claude API "Context windows", overflow behavior: stop_reason
 *   `model_context_window_exceeded`; earlier Claude returns a validation error), and Gemini 4 on
 *   `google` (Gemini API "Long context": one window shared by input and output, the output capped to
 *   what remains).
 * - `strict`: rejects it with HTTP 400. DeepSeek ("maximum context length is N tokens. However, you
 *   requested X tokens (A in the messages, B in the completion)"), and Claude before 4.5.
 * - `separate`: the output budget does not come out of the input window. Gemini 3 and 2.5 on `google`
 *   (Gemini API "Long context": separate 1M input and 64K output budgets). ICM states this in its
 *   `project` answer (`separateOutputBudget`, Q-AX), so Core fits the reply without subtracting input
 *   and the route needs no reply-room reserve, except on Antigravity: Google's first-party
 *   documentation describes its own Gemini API, and that Antigravity's `antigravity-gemini-3.8-*`
 *   accepts a full input window plus the full requested output is ASSUMED, not established. If it
 *   did not, every request above about the window minus 65,536 plus the late floor's 16K would fail
 *   its turn (one late round withholds about 16K; the retry asks the full reply again). So an
 *   Antigravity route makes no claim and keeps R-118's reserve until the premise is established
 *   (director decision, option (a)).
 * - `unknown`: none of these is established, including Claude or Gemini reached through another
 *   provider's route. Treated as `strict`/`separate`, the conservative case: ICM then keeps the whole
 *   reference reply at its boundary whatever the provider does.
 */
export type ReplyRoomFamily = "lenient" | "strict" | "separate" | "unknown"

/**
 * Whether ICM states `outputBudget: "separate"` in its `project` answer for this request's route (Q-AX,
 * CP-ocp-097 v0.83 §17.42): first-party Gemini 3 and 2.5 on `google`, named so by the backing model ID.
 * That is the `separate` family less Antigravity (see `replyRoomFamily`), and less a route whose explicit
 * API model ID does not itself name Gemini 3 or 2.5: the API model ID names the backing model, so a
 * configured Gemini name over an unrecognized backing ID establishes nothing and keeps R-118's reserve.
 * With a finite positive figure, Core's managed refit then fits the reply to the requested output (the
 * catalog output, else 32,000, at most 256,000) without subtracting input; input past the provider's
 * input limit stays the floor's job. The claim is ICM's. If the provider in fact counts the reply
 * against the input window, a request whose figure is above about the window minus the requested
 * output is rejected (see `replyRoomFamily`'s premise).
 */
export const separateOutputBudget = (identity: RouteIdentity): boolean =>
    replyRoomFamily(identity) === "separate" && !isAntigravityRoute(identity) &&
    (!identity!.apiModelId || separateGemini(geminiVersion(identity!.apiModelId)))

/** A model reached through Antigravity, named so in its model or API model ID (`antigravity-gemini-3.8-flash-high`). */
const ANTIGRAVITY = /(?:^|[./_-])antigravity-/i
const isAntigravityRoute = (identity: RouteIdentity): boolean =>
    !!identity && (ANTIGRAVITY.test(identity.modelId) || ANTIGRAVITY.test(identity.apiModelId ?? ""))

/** A Claude model ID's version: v1's parse (acf-main `provider/transform.ts` `anthropicModernAdaptive`). */
const claudeVersion = (id: string): { major: number; minor: number } | null => {
    const version = /(?:^|[./_-])claude-(?:[a-z]+-)?(\d+)(?=([.-](\d{1,2})(?!\d))?)\2(?:[.@-]|$)/i.exec(id)
    return version ? { major: Number(version[1]), minor: Number(version[3] ?? 0) } : null
}
/** A Gemini model ID's version, for example `gemini-3.8-flash` or `antigravity-gemini-4-argon-high`. */
const geminiVersion = (id: string): { major: number; minor: number } | null => {
    const version = /(?:^|[./_-])gemini-(\d+)(?:\.(\d+))?(?:[.-]|$)/i.exec(id)
    return version ? { major: Number(version[1]), minor: Number(version[2] ?? 0) } : null
}

/** Gemini 3 and 2.5: separate input and output budgets on Google's own Gemini API. */
const separateGemini = (version: { major: number; minor: number } | null): boolean =>
    !!version && (version.major === 3 || (version.major === 2 && version.minor === 5))

/** The route's `ReplyRoomFamily`. The API model ID is read first, since it names the backing model. */
export const replyRoomFamily = (identity: RouteIdentity): ReplyRoomFamily => {
    if (!identity) return "unknown"
    if (isDeepSeekFamilyRoute(identity)) return "strict"
    const provider = identity.providerId.toLowerCase()
    if (provider === "anthropic") {
        const claude = claudeVersion(identity.apiModelId ?? "") ?? claudeVersion(identity.modelId)
        if (claude) return claude.major > 4 || (claude.major === 4 && claude.minor >= 5) ? "lenient" : "strict"
    }
    if (provider === "google") {
        const gemini = geminiVersion(identity.apiModelId ?? "") ?? geminiVersion(identity.modelId)
        if (gemini?.major === 4) return "lenient"
        if (separateGemini(gemini)) return "separate"
    }
    return "unknown"
}

/**
 * The reference reply's cap (R-108, R-118): 32,000, v1's code default request (`OUTPUT_TOKEN_MAX`)
 * and Core's fallback (`OUTPUT_TOKEN_FALLBACK`). This is R-118's adopted minimum-reply policy, pending
 * the director's disposition of review C-1; it is not a measurement of what deployed v1 left. The v1
 * launcher raises the pre-hook default with OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX, v1's built-in
 * OpenAI `chat.params` hook then removes the cap, and a strict provider rejects v1's request at v1's
 * line; none of that is followed here.
 */
export const REPLY_ROOM_REFERENCE_OUTPUT = 32_000
/** Core's primary-request window headroom (`WINDOW_HEADROOM`) in its output fit. */
export const CORE_WINDOW_HEADROOM = 0.01
/**
 * Core's output minimum (`OUTPUT_TOKEN_MIN`): its fit never asks for less than this, or than the
 * requested cap when that is lower, however little room the window has left.
 */
export const CORE_OUTPUT_MINIMUM = 1_024

/** The reference reply: min(catalog output, 32,000), or 32,000 with no output known. */
export const referenceReply = (output: number | undefined): number =>
    Math.min(output !== undefined && output > 0 ? output : REPLY_ROOM_REFERENCE_OUTPUT, REPLY_ROOM_REFERENCE_OUTPUT)

/**
 * The reply room ICM 3.x keeps at the boundary on this route (CP-ctx-074 R-118), under the adopted
 * reference reply (`REPLY_ROOM_REFERENCE_OUTPUT`). On a `lenient` route the provider ends the reply at
 * the window, so v1's request left min(reply, context − window) at its boundary `window` (the input
 * limit, else the context). On every other route the whole `reply` is kept: a `separate` budget gives
 * it at any input (where ICM states it, Q-AX, Core fits it whatever the input and `replyRoomReserve` needs none), and
 * on a `strict` route it is the reserve v1's DeepSeek floor (655efe00) adopts.
 * The catalog output counts when it is below 32,000, since Core never requests more than that.
 */
export const referenceReplyRoom = (
    family: ReplyRoomFamily, context: number, window: number, output: number | undefined,
): number => {
    const reply = referenceReply(output)
    return family === "lenient" ? Math.min(reply, Math.max(0, context - window)) : reply
}

/**
 * The input room ICM leaves for the reply below the context, or null where Core's fit needs none.
 *
 * On OpenCode v2 Core chooses `max_tokens` (`session/model-request.ts` `outputLimit`, 496211fe):
 *   requested = min(limit.output > 0 ? limit.output : 32_000, 256_000)
 *   room      = floor(context × (1 − 0.01)) − measured − ceil(estimated × 1.15)
 *   maxTokens = min(requested, max(1_024, room))
 * Q-AU2 (CP-ocp-097 v0.79 §17.38) fits a managed primary request to the owner's figure F with
 * nothing estimated, so at figure F the reply gets min(requested, max(1,024, S − F)), with
 * S = floor(0.99 × context). `requested` is never below the reference reply.
 *
 * The rule: at every figure o below ICM's line, Core's reply is at least the reference room at o below
 * v1's line, for every o, so the guarantee does not depend on the configured floor margins. Where
 * the reference reply exceeds Core's minimum, that line is S − (reference room at the boundary): Core
 * leaves the boundary's room there, and below it Core's room grows token for token, never slower than
 * the reference's. A `lenient` route's room at the boundary can be less than the minimum (nothing, on
 * a whole-window route), where Core asks for 1,024; the first figure below the line where the
 * reference exceeds 1,024 then binds, at the same line. The reserve is that room plus Core's 1%
 * headroom, context − S.
 *
 * A `separate` route whose budget ICM states in its `project` answer (`separateClaimed`, Q-AX) needs
 * no reserve at any output (null): Core then fits the requested output without subtracting input, so
 * the line stays at the window, input limit first. Unclaimed (Antigravity), it keeps R-118's reserve
 * below: the whole reference reply plus Core's headroom.
 *
 * Where the reference reply is 1,024 or less, Core asks for all of it at every figure, so the fitted
 * reply never falls short. A `lenient` or `separate` route then needs no reserve (null). A `strict`
 * route, and an `unknown` one, treated as strict, still need input plus the reply to fit the context,
 * so the reserve is the reply itself, with no headroom.
 *
 * Examples at context 1,000,000 with no input limit: Claude 4.5+ on `anthropic` (lenient), reserve
 * 10,000, boundary 990,000, trigger 986,000 (4,000 left, as v1 at 996,000) and recovery 974,000
 * (16,000, as v1 at 984,000); DeepSeek (strict), reserve 42,000, boundary 958,000, leaving 32,000,
 * 36,000 and 48,000. With a catalog output of 512: Claude unchanged (null); DeepSeek reserve 512.
 */
export const replyRoomReserve = (
    family: ReplyRoomFamily, context: number, window: number, output: number | undefined, separateClaimed = false,
): number | null => {
    if (family === "separate" && separateClaimed) return null
    const reply = referenceReply(output)
    if (reply > CORE_OUTPUT_MINIMUM)
        return referenceReplyRoom(family, context, window, output) +
            (context - Math.floor(context * (1 - CORE_WINDOW_HEADROOM)))
    return family === "lenient" || family === "separate" ? null : reply
}

/**
 * The route identity of THIS request, or null with no serving request. The serving model governs
 * (CP-ctx-074 N-3): it reads `requestContext.servingModel`, set from the same serving resolution as
 * the bound capacity, so a stale `modelLimitsFor` left by a path that did not refresh it never
 * decides another model's family. The API model ID is used only while `modelLimitsFor` describes the
 * serving model. On v2 every path that binds the limits sets the serving model with them (`prepare`,
 * cold selection and the survival clone in `lib/host/v2`), and reset clears both, so without a
 * serving model there is no request to reserve for. v1's fallback to `modelLimitsFor` served v1's
 * hydration before the first request, which 3.x does not have.
 */
export const servingRouteIdentity = (state: SessionState): RouteIdentity => {
    const serving = state.requestContext?.servingModel
    const cached = state.modelLimitsFor
    return !serving ? null : {
        providerId: serving.providerID,
        modelId: serving.modelID,
        apiModelId: cached && cached.providerId === serving.providerID && cached.modelId === serving.modelID
            ? cached.apiModelId
            : null,
    }
}

/**
 * THIS request's reply-room ceiling (CP-ctx-074 R-118; R-108 is its DeepSeek case, v1
 * 655efe00/5bc8eb33), or null where it does not bind. The ceiling is context − `replyRoomReserve`;
 * it binds only when it is below the host window (the input limit, else the context). Otherwise, or
 * where the route needs no reserve, Core's fit already leaves at least the reference reply room below
 * ICM's line, the route is unaffected, and null keeps every consumer's base value. Null too with no
 * route identity, or an unknown or non-finite context.
 *
 * This covers Core's DEFAULT request only; a hook or configuration that sets `max_tokens` itself is
 * not covered. Core's 1,024 output minimum can be what Core asks for at the boundary of a bound route
 * where the reference room there is below it (a whole-window lenient route: 1,024 where v1 left
 * nothing); `replyRoomReserve` accounts for the minimum.
 */
export const replyRoomCeiling = (state: SessionState): number | null => {
    const identity = servingRouteIdentity(state)
    if (!identity) return null
    const context = state.modelContextLimit
    if (context === undefined || !Number.isFinite(context) || context <= 0) return null
    const window = state.modelInputLimit && state.modelInputLimit > 0 ? state.modelInputLimit : context
    const reserve = replyRoomReserve(replyRoomFamily(identity), context, window, state.modelOutputLimit, separateOutputBudget(identity))
    if (reserve === null) return null
    const ceiling = context - reserve
    return ceiling > 0 && ceiling < window ? ceiling : null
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
 * Where the serving request's reply-room ceiling binds (`replyRoomCeiling`, CP-ctx-074 R-118; v1
 * 5bc8eb33 for its DeepSeek case), the ceiling is the lower of that and the base: the limit shown,
 * the percentage and, with compaction off, the overflow floor's boundary then agree. On v2 the input
 * limit is always set when the context is known (`bindCapacity`), so the narrowing is a minimum, not
 * v1's no-input-limit fallback. Every route where it does not bind returns the base value unchanged.
 */
export const getDisplayCeiling = (state: SessionState): number => {
    const base = state.modelInputLimit && state.modelInputLimit > 0
        ? state.modelInputLimit
        : (state.modelContextLimit ?? 0)
    const ceiling = replyRoomCeiling(state)
    return ceiling !== null && ceiling < base ? ceiling : base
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
        // A request's boundary never exceeds its reply-room ceiling here either.
        const ceiling = replyRoomCeiling(state)
        return ceiling !== null ? Math.min(boundary, ceiling) : boundary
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
    isNativelyCompacted(state, msg) || isReplayExcluded(msg) || compressionOmittedMessageIds.has(msg.info.id)

/**
 * CP-ctx-101 C1 — a stored row Core never sends (a refused response, `host/v2/replay.ts::replayExcluded`).
 * Its ordinal stays; only its membership in the model's view changes. Host rows only; v1 messages carry no host.
 */
export const isReplayExcluded = (msg: WithParts): boolean => msg.host?.row.replayExcluded === true

/**
 * CP-ctx-101 (fourth review B1, fifth review B1) — whether a whole-message keep (a compress `preserve` naming a message)
 * is current. A message in the model's view is; so is a refused row (`isReplayExcluded`) that is neither natively
 * compacted nor omitted by ICM: Core sends none of its content, but still shows its snapshot recovery note, labelled
 * with the row's number, while it is unomitted, and the keep holds exactly that. One predicate for every reader of a
 * message keep: compress's admission, the check a later compress makes against the queue
 * (`queue-result.ts::assertNoStaleQueuedCompressPreserve`) and execution (`staged-queue.ts`). A compound preserve's
 * parent keeps `isMessageOutsideModelView`, so nothing inside a refused row is reached.
 */
export const isKeptMessageCurrent = (
    state: SessionState,
    msg: WithParts,
    compressionOmittedMessageIds: ReadonlySet<string>,
): boolean =>
    isReplayExcluded(msg)
        ? !isNativelyCompacted(state, msg) && !compressionOmittedMessageIds.has(msg.info.id)
        : !isMessageOutsideModelView(state, msg, compressionOmittedMessageIds)

/**
 * CP-ctx-101 C8 (review S3, R3-B2): Core sends no reasoning from a row whose reasoning it drops (`host/v2/replay.ts`
 * `dropsReasoning`: any error, or interrupted reasoning), so every reader that values the request carries none either:
 * the presented copy (`policy-view.ts::cleanSources`), the application views (`application-accounting.ts::countingForm`)
 * and compress's staging estimate (`compress.ts::computeLiveRemoved`). Drop only: no `native` mirror (CP-ctx-101 D3).
 * Returns the message itself when nothing is dropped.
 */
export const withoutDroppedReasoning = (msg: WithParts): WithParts =>
    msg.host?.row.reasoningDropped && msg.parts.some((part) => part.type === "reasoning")
        ? { ...msg, parts: msg.parts.filter((part) => part.type !== "reasoning") }
        : msg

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

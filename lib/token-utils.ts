import { buildRawMessageIndex, classifyOperation, deriveAppliedCallIndex } from "./messages/active-representation"
import type { PluginConfig } from "./config"
import { materializeCandidateActiveTable } from "./state/output-authority-candidate-render"
import { certifiedCurrentCompressionSnapshot, type CurrentCompressionSnapshot } from "./state/current-compression"
import { computeOrderedPartIdsFingerprint } from "./state/fingerprints"
import type { ActiveOutput, ActiveRepresentationTable, ToolRevisionStreamJournal } from "./state/types"
import { SessionState, WithParts } from "./state"
import { AssistantMessage, UserMessage } from "@opencode-ai/sdk/v2"
import { Logger } from "./logger"
import { countLegacyBody } from "./accounting/legacy-body-counter"
import { countBody, selectedBodyCounter } from "./state/ordinary-accounting"
import { spliceShellBody } from "./host/v2/shell-rows"
// CP-ICM-reasoning-token-overflow-accounting §8: o200k (GPT-4o/4.1/5.x + codex) tokenizer, used
// ONLY on the overflow path (never in the shared countTokens/estimateTokensBatch). Static subpath
// import; an import-time failure of this subpath is covered by a build + runtime smoke test (§8.4),
// NOT the encode-time try/catch below.
// CP-ctx-058 L5a fixes B4 — the ORDINARY adapter's literal primitive, not a second raw `encode`
// binding. The direct `gpt-tokenizer` import that stood here let this module encode with the
// library default while `o200k-body-counter` encoded with `disallowedSpecial: new Set()`; one
// import means one rule, and the divergence cannot reappear by editing only one site.
import { countO200kBodyLiteral } from "./accounting/o200k-body-counter"
import { GPT_GENERATION_CLASS_PATTERN } from "./accounting/model-registrations"
import { getLastUserMessage, isMessageOutsideModelView, isNativelyCompacted } from "./shared-utils"
import {
    REMOVED_TOOL_OUTPUT_REPLACEMENT,
    REMOVED_QUESTION_INPUT_REPLACEMENT,
    REMOVED_TOOL_ERROR_INPUT_REPLACEMENT,
} from "./messages/apply-management"

/**
 * True when an assistant message carries a genuine tokenized reading — output tokens OR reasoning
 * tokens (CP-ICM-reasoning-token-overflow-accounting §2.6). Widens the former `output > 0`-only
 * backward-scan predicate so a completed REASONING-ONLY step (stored `output = outputTokens −
 * reasoning = 0` while `reasoning > 0`) is still a selectable omitted-reasoning source. Shared by
 * every ICM accounting scan (updateContextUsage, preflightOverflowAccounting,
 * findLastTokenizedAssistantIndex, and the /icm context diagnostic scan) so they stay in lockstep.
 * Scoped to a one-invariant predicate — it owns NO arithmetic/provenance, so it does not broaden
 * blast radius.
 */
export function hasTokenizedAssistantUsage(
    tokens: { output?: number | null; reasoning?: number | null } | undefined | null,
): boolean {
    return (tokens?.output ?? 0) > 0 || (tokens?.reasoning ?? 0) > 0
}

/** The newest assistant carrying a genuine tokenized reading — the message every accounting
 *  path selects, factored out so the F2 latch tests the SAME selection they do. */
export function findNewestTokenizedAssistant(messages: WithParts[]): WithParts | null {
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        if (msg?.info?.role !== "assistant") continue
        if (hasTokenizedAssistantUsage((msg.info as any).tokens)) return msg
    }
    return null
}

/**
 * INPUT-SIDE reading helpers (CP-ctx-047 D-8). The pair above answers "does this message carry a
 * completed GENERATION" (output/reasoning). This pair answers "does it carry a PROVIDER READING of
 * the input side" - a different question, with different arithmetic.
 *
 * They are exported together, and must be used together, for the same reason
 * `findNewestTokenizedAssistant` exists: a selector and the arithmetic measured on what it selects
 * have to ask the SAME question. `/icm context` previously asked two. It selected the session's
 * first reading on `input > 0 || cache.read > 0`, then measured `input + cache.read` - omitting
 * `cache.write` from BOTH. On a first request whose prefix is cache-written that drops most of the
 * fixed tier, which is precisely the case the tier exists to report; and a reading whose input side
 * is entirely cache-write could be skipped by the selector before the arithmetic ever ran.
 *
 * `cache.write` belongs in both. For Anthropic, input / cache.read / cache.write are disjoint
 * partitions of total input (`hooks.ts:619-625` - "cache.write MUST be included - excluding it
 * causes dramatic underreporting").
 */
type InputSideTokens =
    | {
          input?: number | null
          cache?: { read?: number | null; write?: number | null } | null
      }
    | undefined
    | null

/** Every input-side component the provider reported, summed - ICM's own count convention. */
export function inputSideTotal(tokens: InputSideTokens): number {
    return (tokens?.input ?? 0) + (tokens?.cache?.read ?? 0) + (tokens?.cache?.write ?? 0)
}

/** True when an assistant message carries a provider reading of the input side. */
export function hasProviderReading(tokens: InputSideTokens): boolean {
    return inputSideTotal(tokens) > 0
}

/** The EARLIEST assistant carrying a provider reading: the session's first request, whose input
 *  side holds the fixed tier plus the first real user message (CP-ctx-047 2.6). */
export function findFirstProviderReading(messages: readonly WithParts[]): WithParts | null {
    for (const msg of messages) {
        if (msg?.info?.role !== "assistant") continue
        if (hasProviderReading((msg.info as any).tokens)) return msg
    }
    return null
}

/**
 * §9.4 F2-FIRST-PROJECTION — must this step project the FULL current view?
 *
 * True while the session's newest reading is still the one it INHERITED (or while there is no
 * reading at all, which is no better evidence). The inherited reading remains a valid
 * same-currency BASE; what it cannot do is anchor growth for a view it was never measured
 * against, so growth must cover everything rather than only what follows it.
 *
 * HOMED HERE, and that placement is the fix rather than an incidental. The first version of
 * this latch was read only inside `updateContextUsage`, below its `contextAwareness.enabled`
 * guard — so the supported overflow-only configuration never applied it, and C-4 supplied a
 * correctly-denominated unit to a projection that stayed anchored to the stale reading. A
 * predicate both accounting paths import, evaluated at the projection seam they share, is what
 * makes the property config-blind. This module is that home because `sync.ts`,
 * `overflow-protection.ts` and `hooks.ts` all already depend on it, while `shared-utils.ts`
 * cannot host it — `token-utils` imports THAT, so the arrow would close a cycle.
 */
// CP-ctx-077 R6: null records a first transform that did NOT arm. The decision is made
// once, before auto-apply; records created later in an always-off process were never markers.
const appliedCallFeatureOffCutoffs = new WeakMap<SessionState, number | null>()

export function observeAppliedCallFirstTransform(state: SessionState, config: PluginConfig): void {
    if (appliedCallFeatureOffCutoffs.has(state)) return
    const cutoff = config.tools?.settings?.appliedCallPlaceholders === false &&
        deriveAppliedCallIndex(state.outputAuthority, state.manage.regionRevisions, () => true).size > 0
        ? Date.now() : null
    appliedCallFeatureOffCutoffs.set(state, cutoff)
}

/** Never cleared: undo removing an earned reading resumes the restored-input charge. */
export function requiresAppliedCallFeatureOffCharge(state: SessionState, messages: Iterable<WithParts>): boolean {
    const cutoff = appliedCallFeatureOffCutoffs.get(state)
    return cutoff != null && !hasEarnedReadingAfter(messages, cutoff)
}

export function requiresFullCurrentViewProjection(state: SessionState, messages: WithParts[]): boolean {
    const cutoff = state.contextAwareness.inheritedReadingCutoff
    return cutoff !== undefined && !hasEarnedReadingAfter(messages, cutoff)
}

/*
 * WHY THERE IS NO RETIREMENT FUNCTION HERE — the arc's final simplification, recorded so the
 * machinery is not helpfully reinstated.
 *
 * The cutoff is PERMANENT PROVENANCE, not clearable state. It records a fact about how this
 * session began, and that fact never stops being true. Earlier shapes treated observing an
 * earned reading as grounds to delete it, which made the evidence IRREVERSIBLE while OpenCode
 * history is REVERSIBLE: a later revert can delete every earned assistant, re-expose the
 * inherited reading, and leave nothing able to recognize it — measured at 4,030 projected
 * against 40,001 tokens of restored source, where retaining the cutoff gives 44,035.
 *
 * So the question is asked FRESH each step against the view as it stands, and the answer is
 * allowed to change in both directions. Revert then self-heals with no revert hook, no re-arm
 * path, and no lifecycle to get wrong: earned readings vanish and full projection resumes;
 * they reappear and ordinary anchoring resumes. Retirement, one-shot semantics, and the whole
 * question of *when* to clear leave the codebase with the function that used to answer them.
 *
 * The residual cost is bounded and deliberate: a reduced-carry session carries one number for
 * its lifetime. That is the price of the property, and it buys the elimination of an entire
 * class of lifecycle defect — three of which this arc found by exhausting the alternatives.
 */

/**
 * Is there a tokenized assistant created STRICTLY AFTER `cutoff` in the view as it stands NOW?
 *
 * Asked fresh on every step, never cached and never latched. Three deliberate conservatisms,
 * each keeping the correction in force when proof is absent:
 *
 *   - no reading at all is not evidence of supersession;
 *   - a non-finite or missing timestamp is not proof of recency;
 *   - a TIE is not proof either (`>`, never `>=`), since same-millisecond creation cannot
 *     establish which came first.
 *
 * Scanning for ANY newer reading rather than only the newest is what makes a single deletion
 * harmless: removing one earned reading while another survives must not reactivate the
 * correction.
 */
function hasEarnedReadingAfter(messages: Iterable<WithParts>, cutoff: number): boolean {
    for (const msg of messages) {
        if (msg?.info?.role !== "assistant") continue
        if (!hasTokenizedAssistantUsage((msg.info as any).tokens)) continue
        const created = (msg.info as any).time?.created
        if (typeof created === "number" && Number.isFinite(created) && created > cutoff) return true
    }
    return false
}

/**
 * The cutoff a session should carry given a message prefix it did not earn: the creation time
 * of the newest tokenized assistant in that prefix, or `undefined` when the prefix holds none.
 *
 * `undefined` is a real answer rather than a failure: with no tokenized assistant there is no
 * stale projection base to distrust, so the session will take its first reading against its
 * own view and needs no correction.
 *
 * ONE caller, and that is the point: the reduced-carry fork, the only site that ARMS. It arms
 * because dropping compression makes strictly more content render, so every reading in the
 * prefix — including the newest — measured a view that no longer exists.
 *
 * A fork of an already-armed session does NOT come here. It copies the cutoff verbatim, because
 * the cutoff is permanent provenance naming an instant and a fork preserves `time.created`, so
 * the ancestor's instant is directly comparable to the descendant's own messages. Re-deriving a
 * descendant cutoff from its prefix is what reclassified an honest post-cutoff reading as
 * inherited once the cutoff stopped being deleted on first evidence.
 */
export function inheritedReadingCutoffFor(messages: WithParts[]): number | undefined {
    const reading = findNewestTokenizedAssistant(messages)
    // CP-ctx-056 §4.4 (R-6) — A PRESENT UNUSABLE READING IS NOT "NO READING".
    //
    // The two answers mean opposite things. No reading at all is a real `undefined`: there is no
    // stale projection base to distrust, so the session takes its first reading against its own
    // view and needs no correction (the paragraph above). A reading that EXISTS but whose
    // creation time cannot be read is the opposite case — the stale base is there, the correction
    // IS owed, and returning `undefined` would silently disarm the guard at exactly the moment it
    // is needed. The former single expression collapsed both into `undefined`.
    if (!reading) return undefined
    const created = (reading.info as any)?.time?.created
    // Non-negative safe integer, matching what destination validation requires of the value this
    // produces (`migration.ts:703-708`) — so a cutoff that would be refused on arrival is refused
    // at extraction instead of travelling. The decisive case is a present tokenized assistant with
    // MISSING time; a negative finite value was already refused downstream, and is folded in here
    // only so one domain governs both ends rather than two that must agree.
    if (typeof created !== "number" || !Number.isSafeInteger(created) || created < 0) {
        // Fixed and value-free: the caller's existing catch (`fork.ts:139-162`) reports that no
        // inherited ICM state was written, leaves the source untouched and does not publish the
        // target candidate. No new result union or user operation is needed.
        throw new Error(
            "Inherited reading has no usable creation timestamp; refusing reduced ICM state transfer.",
        )
    }
    return created
}

/**
 * Return the exact reasoning tokens (R) opencode reported for the assistant message with the given
 * id, or 0 if that id is absent / not an assistant / carries no reasoning
 * (CP-ICM-reasoning-token-overflow-accounting §2.3). Used to resolve the sticky-baseline anchor's
 * own reasoning (R_anchor) BY ID — correct even after an R2 reconcile advances anchorCreatedAt
 * while retaining anchorMessageId.
 */
export function getAssistantReasoningTokens(messages: WithParts[], id: string): number {
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        if (msg.info.id === id && msg.info.role === "assistant") {
            const tokens = (msg.info as AssistantMessage).tokens
            return tokens?.reasoning ?? 0
        }
    }
    return 0
}

export function getCurrentParams(
    state: SessionState,
    messages: WithParts[],
    logger: Logger,
): {
    providerId: string | undefined
    modelId: string | undefined
    agent: string | undefined
    variant: string | undefined
} {
    const userMsg = getLastUserMessage(messages)
    if (!userMsg) {
        logger.debug("No user message found when determining current params")
        return {
            providerId: state.requestContext.servingModel?.providerID,
            modelId: state.requestContext.servingModel?.modelID,
            agent: undefined,
            variant: state.variant,
        }
    }
    const userInfo = userMsg.info as UserMessage
    const agent: string = userInfo.agent
    // Some historical/test message records omit model identity. Callers that require an exact
    // current tuple must fail closed rather than turning that absence into a transform failure.
    const providerId: string | undefined =
        state.requestContext.servingModel?.providerID ?? userInfo.model?.providerID
    const modelId: string | undefined =
        state.requestContext.servingModel?.modelID ?? userInfo.model?.modelID
    const variant: string | undefined = state.variant ?? userInfo.variant

    return { providerId, modelId, agent, variant }
}

export function countTokens(text: string): number {
    return countLegacyBody(text)
}

export function estimateTokensBatch(texts: string[]): number {
    if (texts.length === 0) return 0
    return countTokens(texts.join(" "))
}

// ============================================================================
// CP-ICM-reasoning-token-overflow-accounting §8 — provider-accurate tokenization
// (OVERFLOW PATH ONLY). These NEVER touch the shared countTokens/estimateTokensBatch
// above, so varying the overflow counter leaves the shared surfaces byte-identical —
// the blast-radius guarantee, still tested as T5. The overflow path re-tokenizes live
// content every step and reads no cache, so swapping the tokenizer here is cache-safe.
//
// WHAT THOSE SHARED WRAPPERS SERVE CHANGED AT CP-ctx-058: no longer display, management
// or the toolParameters cache, which count through the session's ordinary registry
// counter — on a qualified route, that route's own profile. The wrappers are retained for
// the incumbent bases below and one dormant `ui/utils.ts` call;
// `tests/cp058-claude2-reach-census.test.ts` is the authority for that list and for the
// reason each remaining site keeps its reach.
// ============================================================================

/** Overflow-scoped token counter. `kind` is a stable label recorded in the overflow log
 *  (`o200k` / `claude2x<factor>` / `bytelen` / `claude2`) so the tokenizer choice is verifiable. */
export interface OverflowTokenCounter {
    count(text: string): number
    countBatch(texts: string[]): number
    kind: string
}

/** Default Claude-2→current-Claude correction factor (§8/DD-5a); resolved `?? 1.35` at use. */
export const DEFAULT_ANTHROPIC_TOKEN_FACTOR = 1.35

/**
 * o200k token count. CP-ctx-058 A3/EP-C REMOVED THE BLANKET CATCH that stood here.
 *
 * It returned `Buffer.byteLength` on any encode error — and reported that number under the
 * `o200k` label. The arithmetic was defensible (byte length is a true upper bound on any BPE token
 * count, so it can only over-project); the LABEL was not. A byte count wearing a tokenizer's name
 * is exactly the mislabelling EP-11 and §5.4 forbid: "No number from X is reported solely as Y."
 * It also hid the failure completely, so nothing downstream could drop the affected candidate,
 * degrade the affected term, or record what happened.
 *
 * WHY THE REMOVAL WAITED FOR §5.4 (EP-C). This primitive sits on the OVERFLOW path via
 * `resolveOverflowTokenCounter`, which is the transport-safety floor. Removing the catch before a
 * policy existed to receive the error would have let a literal-marker encode failure escape into
 * transport — trading a mislabelled number for a failed request, which is strictly worse. The
 * policy now lives in `messages/overflow-currency.ts` and is applied path-specifically at every
 * counting site: candidates drop with zero credit, growth and reach degrade to bytes under an
 * explicit `bytelen-degraded-from-<profileId>` status, and no counter error aborts a request.
 *
 * Literal token-looking strings, malformed Unicode and long inputs are REQUIRED SUCCESSFUL cases
 * (§5.4), not exceptions this function is expected to swallow.
 */
function countO200k(text: string): number {
    if (!text) return 0
    // CP-ctx-058 L5a fixes B4 — THE SAME PRIMITIVE THE ORDINARY ADAPTER USES, not a second
    // encoding rule. This called `encodeO200k(text)` with the library default, which THROWS on any
    // literal `<|endoftext|>`-shaped string in a body; the ordinary adapter counts the same string
    // as the 7 text tokens it is. CP A3 requires both paths to reuse the corrected primitive, and
    // two rules disagreeing about what a body contains is a mixed-basis defect wearing an
    // error's clothes. L5a removed this function's blanket CATCH; it left the wrong ENCODER, so a
    // literal marker still could not be counted — it merely failed louder.
    return countO200kBodyLiteral(text)
}

const byteLength = (text: string): number => (text ? Buffer.byteLength(text, "utf8") : 0)

/**
 * Resolve the OVERFLOW-ONLY token counter for the active model (§8.3).
 *
 * ⚠ THIS IS THE DECLARED INCUMBENT RESOLVER, not the whole of overflow counting (CP-ctx-058 §5.3).
 * It answers the currency decision "no qualified profile applies". A route that DOES admit a
 * qualified profile denominates its transaction in that profile's own arithmetic, with no
 * multiplier reaching it (EP-15); `messages/overflow-currency.ts` single-homes that split, and
 * `overflowCounterForKind` below reconstructs an incumbent a transaction already stored.
 *
 * Deterministic from (modelId, providerId, anthropicTokenFactor), so independent resolution at the
 * two overflow entries yields the identical counter. Routing still prefers stable `modelId` patterns
 * over `providerId` (which varies with the user's provider config), but layers an Anthropic provider
 * alias as a secondary signal for model-family alias drift:
 *   - GPT-5+ / codex / o-series   → o200k, used DIRECTLY (exactness is the goal — we deliberately
 *                                   drop the accidental Claude-2 over-count cushion for GPT).
 *   - Anthropic family brand (`claude|opus|sonnet|haiku|fable`) or provider alias
 *                                 → ceil(claude2 × factor), correcting THIS route's Claude-2
 *                                   estimate toward current-Claude counts. Not a general Claude
 *                                   correction: exact local Opus and Sonnet profiles exist at this
 *                                   branch, and a route admitting one never arrives here. §5.2
 *                                   row 4's resumed legacy HOLD takes the UNSCALED form.
 *   - present but UNRECOGNIZED    → Buffer.byteLength — a conservative upper bound that over-projects,
 *                                   never under-projects (§8.3). Also the safe fail-open if a real
 *                                   GPT/codex id ever fails the pattern match (the one live-pin residual).
 *   - ABSENT modelId (undefined/"") → shared Claude-2 as-is (pre-§8 parity). A real session always
 *                                   carries a model, so this is the test/pathological path only; it
 *                                   keeps model-less callers byte-identical to pre-§8 (T4 parity).
 *
 * NOTE (spec resolution): CP §8.3/T5 say "unknown → bytelen" while T4 says "unknown → Claude-2 as-is,
 * parity with pre-§8 counts" — a genuine contradiction. This splits the two readings by presence:
 * a PRESENT-but-unrecognized model over-projects (bytelen, §8.3/T5 safety); an ABSENT model keeps
 * Claude-2 parity (T4). No production impact (real sessions always have a model); flagged for review.
 */

/**
 * GPT-5+ / codex / o-series routing pattern.
 *
 * MOVED AT CP-ctx-058 L3 to `lib/accounting/model-registrations.ts`, which single-homes it — the full
 * rationale, the CP-055 `26308a6` history and the cl100k-era exclusions live there now. It is
 * RE-EXPORTED here unchanged so this module's importers and the calibration probes in
 * `tests/reasoning-token-overflow.test.ts` keep importing the one shared binding.
 *
 * WHY IT MOVED: L3's ordinary class-proxy policy needs the same rule, and the registry must not import
 * this state-bearing module. A copy in the registry would be the "hand-copied snapshot that can
 * silently drift" this export's former docblock warned against — and the ordinary and overflow paths
 * disagreeing about which models are GPT is a mixed-basis defect, not a cosmetic one.
 *
 * NOTE the deliberate difference in USE, which is not a drift: the ordinary policy additionally
 * requires the `openai` provider, because ordinary counting has no over-projection cushion to make a
 * name-only match safe. Same rule, stricter gate.
 */
export { GPT_GENERATION_CLASS_PATTERN }

export function resolveOverflowTokenCounter(params: {
    providerId?: string
    modelId?: string
    anthropicTokenFactor?: number
}): OverflowTokenCounter {
    // M1 (safety hardening): NORMALIZE the factor at the safety boundary — the config layer only
    // *warns* on a bad value and getConfig() still merges it, so a parseable typo (0.5, 5, NaN,
    // Infinity, "big") would otherwise reach the recovery arithmetic and silently disable the
    // overflow guard (under-projection, or NaN/Infinity netSaved). `?? DEFAULT` only catches
    // null/undefined, so guard type + finiteness + [1,4] range and fall back to 1.35 otherwise.
    const rawFactor = params.anthropicTokenFactor
    const factor =
        typeof rawFactor === "number" &&
        Number.isFinite(rawFactor) &&
        rawFactor >= 1 &&
        rawFactor <= 4
            ? rawFactor
            : DEFAULT_ANTHROPIC_TOKEN_FACTOR
    const model = (params.modelId ?? "").toLowerCase().trim()
    const provider = (params.providerId ?? "").toLowerCase().trim()

    if (model === "") {
        return { count: countTokens, countBatch: estimateTokensBatch, kind: "claude2" }
    }
    if (GPT_GENERATION_CLASS_PATTERN.test(model)) {
        return {
            count: countO200k,
            countBatch: (texts) => (texts.length === 0 ? 0 : countO200k(texts.join(" "))),
            kind: "o200k",
        }
    }
    if (/claude|opus|sonnet|haiku|fable/.test(model) || provider.includes("anthropic")) {
        return {
            count: (text) => Math.ceil(countTokens(text) * factor),
            countBatch: (texts) => Math.ceil(estimateTokensBatch(texts) * factor),
            kind: `claude2x${factor}`,
        }
    }
    return {
        count: byteLength,
        countBatch: (texts) => (texts.length === 0 ? 0 : byteLength(texts.join(" "))),
        kind: "bytelen",
    }
}

/**
 * CP-ctx-058 R9 — reconstruct a DECLARED INCUMBENT counter from the kind a value carries.
 *
 * A qualified P is carried as a profile and resolved through the registry. An incumbent has no
 * profile: its whole identity is its kind, so without this the only way back to a counter was to
 * re-resolve the CURRENT route — which is the defect. Measured: a `bytelen` O of 57,238 continued
 * under `o200k` after a switch to a qualified GPT route, pricing new growth at 605 instead of 2,404.
 * The stored arithmetic, not the arithmetic the session happens to be speaking now, is what the
 * retained number is denominated in.
 *
 * Returns `null` for a kind it cannot parse, and that is load-bearing beyond this call site: R10's
 * coherence check uses the same function to decide whether an incumbent basis is *provable*. A kind
 * that cannot be reconstructed cannot be honoured, and the answer to that is refusal — never a
 * silent fall back to the route, which is exactly what this exists to stop.
 */
export function overflowCounterForKind(kind: string): OverflowTokenCounter | null {
    if (kind === "claude2") {
        return { count: countTokens, countBatch: estimateTokensBatch, kind: "claude2" }
    }
    if (kind === "o200k") {
        return {
            count: countO200k,
            countBatch: (texts) => (texts.length === 0 ? 0 : countO200k(texts.join(" "))),
            kind: "o200k",
        }
    }
    if (kind === "bytelen") {
        return {
            count: byteLength,
            countBatch: (texts) => (texts.length === 0 ? 0 : byteLength(texts.join(" "))),
            kind: "bytelen",
        }
    }
    const scaled = /^claude2x(.+)$/.exec(kind)
    if (scaled) {
        const factor = Number(scaled[1])
        // The SAME normalization boundary `resolveOverflowTokenCounter` applies, for the same
        // reason: a factor outside [1,4] would silently disable the overflow guard. Here an
        // out-of-range value additionally means the stored identity is not reconstructible, so it
        // refuses rather than substituting a default — a guessed factor is a guessed currency.
        if (Number.isFinite(factor) && factor >= 1 && factor <= 4) {
            return {
                count: (text) => Math.ceil(countTokens(text) * factor),
                countBatch: (texts) => Math.ceil(estimateTokensBatch(texts) * factor),
                kind,
            }
        }
    }
    return null
}

export function extractToolContent(part: any): string[] {
    const counted = part.state?.metadata?.icmCounted
    if (counted && part.state?.status === "completed")
        return [spliceShellBody(counted.head + counted.tail, counted.head.length, counted.head.length, part.state.output)]
    const contents: string[] = []

    // Extract tool input for ALL tools (not just edit/write/question).
    // Tool inputs contribute to context tokens and must be counted
    // when estimating savings from management.
    if (part.state?.input) {
        const inputContent =
            typeof part.state.input === "string"
                ? part.state.input
                : JSON.stringify(part.state.input)
        contents.push(inputContent)
    }

    // Extract tool output or error
    if (part.state?.status === "completed" && part.state?.output) {
        const content =
            typeof part.state.output === "string"
                ? part.state.output
                : JSON.stringify(part.state.output)
        const suffix = part.state?.metadata?.icmFloorSuffix
        contents.push(typeof suffix === "string" && !content.endsWith(suffix) ? content + suffix : content)
    } else if (part.state?.status === "error" && part.state?.error) {
        const content =
            typeof part.state.error === "string"
                ? part.state.error
                : JSON.stringify(part.state.error)
        contents.push(content)
        if (part.state.metadata?.icmErrorContent) contents.push(part.state.metadata.icmErrorContent)
    }

    return contents
}

/**
 * The countable text a message contributes to a request: text and reasoning part bodies,
 * plus each tool part's input/output via `extractToolContent`.
 *
 * Extracted so the two callers that value whole messages cannot drift apart on WHAT counts
 * while legitimately differing on HOW it is counted: `estimatePostAnchorGrowth` sums this
 * with the display estimator, and CP-038 §9.4's conservative growth charge sums it with the
 * provider-accurate overflow counter. Message-level filters (compacted, ICM-synthetic) stay
 * at each call site, because which messages are in scope is the caller's question.
 */
export function collectMessageContents(msg: WithParts): string[] {
    const contents: string[] = []
    const parts = Array.isArray(msg.parts) ? msg.parts : []
    for (const part of parts) {
        const p = part as any
        if ((p.type === "text" || p.type === "reasoning") && typeof p.text === "string") {
            contents.push(p.text)
        } else if (p.type === "tool") {
            contents.push(...extractToolContent(p))
        }
    }
    return contents
}

/**
 * Value a prune's reduction from complete canonical before/after parts, not raw bytes behind
 * an unavailable form or a flat managed mark. The common renderer supplies output stubbing,
 * question/error input scrubbing and edit/write part removal. A prior extract-distill body is
 * valued from its current replacement; retained input/envelope bytes receive no removal credit.
 * This is a non-installed successor calculation, not cumulative accounting or current visibility.
 */
export const calculateToolTokenReductions = (
    state: SessionState,
    messages: WithParts[],
    managedToolIds: string[],
    compressionOmittedMessageIds: ReadonlySet<string>,
    current?: { compression: CurrentCompressionSnapshot; active: ActiveRepresentationTable },
    pricedMasses?: Record<string, { ordinary: number; framing: number; added: number }>,
): Readonly<Record<string, number>> => {
    // Structural overhead: API counts tool_use + tool_result wrappers, base64 IDs, and content
    // block markers not in text content. Recovered only where the successor view holds no
    // canonical part at all — the certified form of "the whole part is removed".
    const TOOL_OVERHEAD = 65
    type Term = {
        before: string | readonly string[]
        after?: string | readonly string[]
        structure?: number
    }
    // Representation is resolved inside the try; CURRENCY is applied after the catch, so a counter
    // failure cannot masquerade as a zero-valued successful operation (CP-ctx-053), while a
    // representation failure still returns the frozen-empty disposition (CP-ctx-054).
    const terms = new Map<string, Term[]>()
    const bodyOf = (active: ActiveOutput | undefined): readonly string[] | undefined =>
        active && "canonicalPart" in active ? extractToolContent(active.canonicalPart) : undefined
    try {
        // Production prune/sweep hand over their certified before-view. The hypothetical
        // successor still materializes separately, over the same raw index and survival memo.
        const compression = current ? certifiedCurrentCompressionSnapshot(state, messages, current.compression) : undefined
        const raw = compression?.raw ?? buildRawMessageIndex(messages)
        const compactedCallIds = new Set(raw.orderedToolCallIds.filter((id) => {
            const location = raw.toolsByCallId.get(id)!
            return isNativelyCompacted(state, raw.messagesById.get(location.parentMessageId)! as WithParts)
        }))
        const snapshot = {
            raw, targetCallIds: [...new Set(managedToolIds)],
            compressionView: compression?.view ?? { omittedMessageIds: compressionOmittedMessageIds, compressedParentCallIds: new Set<string>(), activeBlocks: new Map() },
            withholdingView: { withheldCallIds: state.overflowWithheldCallIds, storageOnlyCallIds: new Set<string>() },
            nativeCompactionView: { compactedCallIds },
        }
        const before = current?.active ?? materializeCandidateActiveTable({ ...snapshot, state: state.outputAuthority.outputs }, computeOrderedPartIdsFingerprint)
        const revisions: ToolRevisionStreamJournal = { ...state.outputAuthority.outputs.revisions }
        const applicable: string[] = []
        for (const id of snapshot.targetCallIds) {
            const active = before.get(id)
            if (!active) continue
            if (classifyOperation(active, "prune").kind === "reject") continue
            applicable.push(id)
            // Valuation-only successor; never installed or serialized.
            revisions[id] = { renderFrom: 0, revisions: [{ source: "prune", representation: { kind: "prune" }, commit: { kind: "legacy-unanchored" } }] }
        }
        const after = materializeCandidateActiveTable({ ...snapshot, targetCallIds: applicable, state: { ...state.outputAuthority.outputs, revisions } }, computeOrderedPartIdsFingerprint, compression?.commitSurvives)
        for (const id of applicable) {
            const beforeBody = bodyOf(before.get(id))
            // Defensive: `classifyOperation(..., "prune")` already rejects every bodyless form, so
            // an applicable target without a canonical before-body is unreachable — and worth zero
            // if it ever arrives, exactly as the incumbent single-currency cost difference gave.
            if (beforeBody === undefined) continue
            const afterBody = bodyOf(after.get(id))
            terms.set(id, [
                afterBody === undefined
                    ? { before: beforeBody, structure: TOOL_OVERHEAD }
                    : { before: beforeBody, after: afterBody },
            ])
        }
    } catch {
        // Retain the incumbent representation-failure disposition. Counting is OUTSIDE this
        // catch: a counter failure must not masquerade as a zero-valued successful operation.
        return Object.freeze({})
    }
    // CP-ctx-058 L6b — ONE COUNTER, ONE PASS. This resolved `pairedBodyCounter` and accumulated
    // `ordinary` and `legacy` side by side, each with its own `max(0, before - after)` clamp and
    // its own copy of `term.structure`. The selected counter is the only basis now, so the second
    // accumulator and its clamp are gone rather than folded — a clamp with one operand is the
    // operand.
    const counter = selectedBodyCounter(state)
    const result: Record<string, number> = Object.create(null)
    for (const id of new Set(managedToolIds)) {
        let ordinary = 0
        const mass = { ordinary: 0, framing: 0, added: 0 }
        for (const term of terms.get(id) ?? []) {
            const before = countBody(counter, term.before)
            const after = term.after === undefined ? 0 : countBody(counter, term.after)
            ordinary += Math.max(0, before - after) + (term.structure ?? 0)
            mass.ordinary += before
            mass.framing += term.structure ?? 0
            mass.added += after
        }
        if (pricedMasses) pricedMasses[id] = mass
        result[id] = ordinary
    }
    return Object.freeze(result)
}

export const calculateTokensSaved = (
    state: SessionState, messages: WithParts[], managedToolIds: string[],
    compressionOmittedMessageIds: ReadonlySet<string>,
): number => Object.values(calculateToolTokenReductions(state, messages, managedToolIds, compressionOmittedMessageIds))
    .reduce((sum, value) => sum + value, 0)

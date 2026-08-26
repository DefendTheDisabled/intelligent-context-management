import type { WithParts } from "../state"

/**
 * CP-040 DD-7 — structural replication of OpenCode's complete-branch-closure classifier.
 *
 * MIRRORS `packages/core/src/session/closure-record.ts` at OpenCode **`d8c23abcb`**, condition
 * for condition. That path and that commit are the maintenance coupling this file carries: if the
 * host predicate changes, this copy drifts SILENTLY, because nothing here fails when the two
 * disagree — a drifted copy just answers a question the host would answer differently. The
 * citation plus `closure-record.test.ts` are what make the coupling one a maintainer violates
 * knowingly rather than by accident (the discipline CP-037's A-10 prescribed for an invisible
 * dependency).
 *
 * WHY REPLICATED AND NOT IMPORTED, which is the whole reason this file exists. The metadata key
 * is `acf.branch_closure` — the `acf.` prefix marks branch closure an ACF-FORK feature, not
 * upstream OpenCode. ICM has a standing publication constraint (pure plugin, no dependency on
 * features absent from OpenCode upstream; SAMS `context-management:311`), so importing
 * `@opencode-ai/core/session/closure-record` would make a fork-only module a hard dependency and
 * break it. Replicating structurally, with the key as a plain string literal, satisfies both
 * obligations at once: where upstream never sets the key, `object(part.metadata)` fails on the
 * first probe and the predicate never fires — **inert upstream, correct on the fork**. No
 * upstream feature is required and no import crosses the boundary.
 *
 * The host's own parameter type says replication-by-shape is the intended consumption mode:
 * `ClosureRecordCandidate` is documented as "deliberately structural: both the domain
 * `SessionV1.WithParts` shape and SDK `{ info, parts }` responses satisfy it without importing
 * either representation." ICM's `WithParts` satisfies it as-is. The TUI adapts the same way
 * (`packages/tui/src/util/closure-record.ts` calls it as `{ info: message, parts }`).
 *
 * MATCHES THE HOST'S STRICTNESS EXACTLY — deliberately, and NOT to be "simplified". The host's
 * gate is strict by documented intent: "only a complete pair receives closure-record semantics. A
 * partial or malformed lookalike remains ordinary synthetic transcript data." A weaker ICM gate —
 * say, "one synthetic part carrying the key" — would exclude malformed lookalikes that the host
 * treats as ordinary data, and the error directions here are ASYMMETRIC:
 *
 *   - excluding TOO MUCH is a missed turn boundary — the DD-7 dormancy bug (§0.3), where a
 *     compacted view holding only a host continuation left ICM with no current turn at all; and
 *   - excluding TOO LITTLE is the defect this file repairs.
 *
 * Faithful replication is the only shape that errs in neither direction. Every condition below is
 * load-bearing, including the exact `part.text` reconstructions.
 *
 * THE HOST HAS A SECOND, WEAKER PREDICATE, AND ICM CORRECTLY TAKES THIS ONE. `closure/identity.ts:52-62`
 * excludes on the metadata key ALONE, and says why: "deliberately weaker than
 * `isCompleteClosurePair`: malformed lookalikes must also be excluded here, or copied closure
 * identity could recursively become the next record's source." That weaker form is right for
 * IDENTITY SOURCING, which has a fallback chain to fall through to. ICM's consumer is a TURN
 * SELECTOR with no fallback — losing the turn is the dormancy bug — and every host site that
 * selects a latest/current user message uses the STRICT form: `message-v2.ts:709` (`latest()`),
 * `revert.ts:63`, `prompt.ts:1156`, `compaction.ts:282,401`, `session.shared.ts:137`,
 * `handlers/session.ts:333`, and `tui/util/closure-record.ts:12`. ICM matches its own class.
 */

/** The reserved flat metadata key a complete branch-closure TextPart carries. */
export const CLOSURE_RECORD_METADATA_KEY = "acf.branch_closure"

type Metadata = Record<string, unknown>
type Terminal = "cancelled" | "completed" | "error" | "unknown"

const own = (value: Metadata, key: string) => Object.hasOwn(value, key)
const object = (value: unknown): value is Metadata =>
    typeof value === "object" && value !== null && !Array.isArray(value)
const nonempty = (value: unknown): value is string => typeof value === "string" && value.length > 0
const exactKeys = (
    value: Metadata,
    required: readonly string[],
    optional: readonly string[] = [],
) => {
    const allowed = new Set([...required, ...optional])
    return (
        required.every((key) => own(value, key)) &&
        Object.keys(value).every((key) => allowed.has(key))
    )
}
const terminal = (value: unknown): value is Terminal =>
    value === "cancelled" || value === "completed" || value === "error" || value === "unknown"

const closureSentence = (outcome: Terminal, yielded: boolean) => {
    const state = yielded
        ? "The Task had yielded with attached work outstanding at the fence. "
        : ""
    if (outcome === "cancelled") return `${state}Cancellation won physical closure.`
    if (outcome === "completed")
        return `${state}The tracked execution completed before cancellation took effect.`
    if (outcome === "error")
        return `${state}The tracked execution ended with an error before cancellation took effect.`
    return `${state}The terminal outcome could not be established.`
}

/**
 * Is this the canonical COMPLETE Message/TextPart closure-evidence pair?
 *
 * The one deviation from the host, and it is a guard rather than a condition: `parts` is probed
 * with `Array.isArray` before `.length`, matching this codebase's sibling predicates. The host's
 * type forbids a non-array, so the branch is unreachable through ordinary data; where it is
 * reached it yields `false` — "not a closure record" — which admits the message as a turn, the
 * safe direction per the asymmetry above.
 */
export function isCompleteClosurePair(message: WithParts): boolean {
    const info = message.info as any
    const parts = Array.isArray(message.parts) ? message.parts : []
    if (info?.role !== "user" || parts.length !== 1) return false
    const part = parts[0] as any
    if (
        !part ||
        part.type !== "text" ||
        part.synthetic !== true ||
        part.sessionID !== info.sessionID ||
        part.messageID !== info.id
    )
        return false
    if (!object(part.metadata) || !exactKeys(part.metadata, [CLOSURE_RECORD_METADATA_KEY]))
        return false
    const data = part.metadata[CLOSURE_RECORD_METADATA_KEY]
    if (!object(data)) return false

    const source = data.identity_source
    if (
        source !== "prior_user_message" &&
        source !== "session_identity" &&
        source !== "resume_admission"
    )
        return false
    const sourceKeys = source === "prior_user_message" ? ["source_user_message_id"] : []
    const common = [
        "version",
        "freeze_owner_operation_id",
        "generation",
        "fact_key",
        "identity_source",
        ...sourceKeys,
        "record_kind",
        "subject_session_id",
    ]
    if (
        data.version !== 1 ||
        !nonempty(data.freeze_owner_operation_id) ||
        typeof data.generation !== "number" ||
        !Number.isInteger(data.generation) ||
        data.generation <= 0 ||
        !nonempty(data.fact_key) ||
        !nonempty(data.subject_session_id) ||
        (source === "prior_user_message" && !nonempty(data.source_user_message_id))
    )
        return false

    const yielded = own(data, "state_at_fence")
    if (yielded && data.state_at_fence !== "yielded_with_outstanding_work") return false
    if (data.record_kind === "self") {
        if (!exactKeys(data, [...common, "terminal_outcome"], ["state_at_fence"])) return false
        if (data.subject_session_id !== info.sessionID || !terminal(data.terminal_outcome))
            return false
        return (
            part.text ===
            `[Branch closure] This Session's prior Task execution: ${closureSentence(data.terminal_outcome, yielded)}`
        )
    }
    if (data.record_kind === "edge") {
        if (
            !exactKeys(
                data,
                [...common, "owner_session_id", "child_session_id", "terminal_outcome"],
                ["task_part_id", "state_at_fence"],
            )
        )
            return false
        if (
            data.owner_session_id !== info.sessionID ||
            data.subject_session_id !== data.child_session_id ||
            !nonempty(data.child_session_id) ||
            (own(data, "task_part_id") && !nonempty(data.task_part_id)) ||
            !terminal(data.terminal_outcome)
        )
            return false
        return (
            part.text ===
            `[Branch closure] Child Session ${data.child_session_id}: ${closureSentence(data.terminal_outcome, yielded)} Owner Session: ${data.owner_session_id}.`
        )
    }
    if (data.record_kind !== "root") return false
    if (
        !exactKeys(
            data,
            [...common, "requested_root_session_id", "branch_outcome"],
            ["terminal_outcome", "state_at_fence"],
        )
    )
        return false
    if (
        data.requested_root_session_id !== info.sessionID ||
        data.subject_session_id !== data.requested_root_session_id ||
        data.branch_outcome !== "quiesced" ||
        (own(data, "terminal_outcome") && !terminal(data.terminal_outcome)) ||
        (yielded && !own(data, "terminal_outcome"))
    )
        return false
    if (!own(data, "terminal_outcome"))
        return (
            part.text ===
            `[Branch closure] Requested Session ${data.requested_root_session_id}: Its in-scope Task branch reached conversational quiescence.`
        )
    if (!terminal(data.terminal_outcome)) return false
    return (
        part.text ===
        `[Branch closure] Requested Session ${data.requested_root_session_id}: ${closureSentence(data.terminal_outcome, yielded)} Its in-scope Task branch reached conversational quiescence.`
    )
}

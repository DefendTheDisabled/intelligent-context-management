import type { ToolCallBoundary, WithParts } from "./types"

/**
 * CP-038 §2.6 QF-2 / §3.7 / §4.4 — the **invoker** boundary for CLI authority mutations.
 *
 * Two boundary kinds share the `ToolCallBoundary` shape and must not be confused:
 *
 *   · the **stage** boundary (QF-1) — resolved by `resolveAuthoredKey` WITHIN a known
 *     `toolCtx.messageID` by `(tool, canonical input)`, because a plugin tool cannot name
 *     its own call: the plugin `ToolContext` carries no `callID`.
 *   · the **invoker** boundary (QF-2, this module) — resolved by the callID ICM itself
 *     handed the CLI through `shell.env`. Here the caller DOES know its own call ID, so the
 *     resolution is a lookup, not a search: the question is not "which part authored this?"
 *     but "does the Bash tool-call that invoked me still exist in raw storage?".
 *
 * That difference is why this is a separate resolver rather than a parameterization of
 * `resolveAuthoredKey`: the message is unknown, the tool is not the discriminant, and the
 * failure it must detect is a boundary that has been CLEANED UP, not one that was ambiguous
 * at authoring time.
 *
 * **Why the tool name is deliberately not matched.** A callID names exactly one tool call,
 * and by construction this one came from `shell.env` — which OpenCode fires only from the
 * Shell/Bash tool's `shellEnv` (`packages/opencode/src/tool/shell.ts:452-455` at
 * `d8c23abcb`, verified 2026-08-24; the CP cites `:416-425`, which has since drifted).
 * Additionally matching a tool-name literal would couple ICM to `ShellID.ToolID`'s value
 * for no discrimination gain — the callID already carries it.
 */

/**
 * Locate the exact Bash tool-call part that invoked the CLI.
 *
 * Returns `null` — the fail-closed answer QF-2 requires — when the boundary is absent
 * (cleanup removed the part, or the host never persisted it) or ambiguous (≥2 parts share
 * the callID, which would make "the invoking call" undefined). The caller must refuse the
 * authority-changing command BEFORE any mutation on `null`.
 *
 * Scans every message rather than a known one because the invoker's message is exactly what
 * is unknown; the part is persisted in `running` status at tool-call time (§3.7), so it is
 * locatable for the whole life of the invoking Bash call.
 */
export function resolveInvokerBoundary(
    messages: readonly WithParts[],
    callId: string,
): ToolCallBoundary | null {
    if (!callId) {
        return null
    }

    let found: ToolCallBoundary | null = null
    for (const message of messages) {
        const messageId = message?.info?.id
        if (typeof messageId !== "string" || !messageId) {
            continue
        }
        const parts = Array.isArray(message.parts) ? message.parts : []
        for (const raw of parts) {
            const part = raw as any
            if (part?.type !== "tool" || part.callID !== callId) {
                continue
            }
            const partId = part.id
            if (typeof partId !== "string" || !partId) {
                // A part with no id cannot serve as a boundary: QF-4's cleanup
                // reconciliation asks whether THIS part survives, and an unnamed part
                // cannot be re-found. Skipping rather than accepting keeps the boundary
                // meaningful; if it was the only candidate the caller fails closed.
                continue
            }
            if (found !== null) {
                return null // ≥2 candidates — ambiguous, fail closed (QF-2)
            }
            found = { kind: "tool-call", messageId, partId, callId }
        }
    }
    return found
}

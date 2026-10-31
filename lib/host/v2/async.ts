import { createHash } from "node:crypto"
import type { WithParts } from "../../state/types"
import type {
    AsyncCallbackClassificationMap,
    AsyncCallbackState,
    AsyncTaskReturnClassificationResult,
} from "../../messages/async-task-return"
import { asyncLaunchOf, asyncCallbackOf } from "../tool-binding"

/** v2's stored producer/correlation facts, not a new admission policy. Always run over raw. */
export function classifyV2Callbacks(
    messages: readonly WithParts[],
): AsyncCallbackClassificationMap {
    const outcomes = new Map<string, AsyncTaskReturnClassificationResult>()
    const pending: Array<{
        notificationID?: string
        childID?: string
        callID: string
        parent: string
    }> = []
    for (const message of messages) {
        const row = message.host?.row
        if (!row) continue
        if (row.type === "assistant") {
            for (const part of message.parts) {
                if (part.type !== "tool") continue
                const launch = asyncLaunchOf({
                    type: "tool",
                    id: part.callID,
                    name: part.tool,
                    state: part.state,
                })
                if (launch)
                    pending.push({ ...launch, callID: part.callID, parent: message.info.sessionID })
            }
            continue
        }
        const callback = asyncCallbackOf(row)
        if (!callback) continue
        const reject = (reason: string) => outcomes.set(row.id, { kind: "not-classified", reason })
        const first = message.parts[0]
        if (message.parts.length !== 1 || first?.type !== "text" || first.id !== `${row.id}#0`) {
            reject("callback-not-single-source-text")
            continue
        }
        const exact = pending.filter((p) => p.notificationID === callback.notificationID)
        const candidates = exact.length
            ? exact
            : pending.filter(
                  (p) =>
                      p.notificationID === undefined &&
                      !!callback.childID &&
                      p.childID === callback.childID,
              )
        if (candidates.length !== 1) {
            reject("unpaired-none-or-ambiguous")
            continue
        }
        const launch = candidates[0],
            childID = launch.childID ?? callback.childID
        if (
            !childID ||
            (callback.childID !== undefined && callback.childID !== childID) ||
            launch.parent !== message.info.sessionID
        ) {
            reject("callback-source-mismatch")
            continue
        }
        pending.splice(pending.indexOf(launch), 1)
        const state = row.metadata?.state
        const prefix = `<subagent sessionID="${childID}" state="${state}" description="${row.description}">\n`
        const suffix = "\n</subagent>"
        if (
            !["completed", "error", "cancelled"].includes(String(state)) ||
            typeof row.description !== "string" ||
            !first.text.startsWith(prefix) ||
            !first.text.endsWith(suffix) ||
            first.text.length < prefix.length + suffix.length
        ) {
            reject("v2-envelope-mismatch")
            continue
        }
        outcomes.set(row.id, {
            kind: "classified",
            value: {
                kind: "async-task-return",
                state: state as AsyncCallbackState,
                regionTag: state === "completed" ? "task_result" : "task_error",
                childSessionId: childID,
                sourceTaskCallId: launch.callID,
                bodyStart: prefix.length,
                bodyEnd: first.text.length - suffix.length,
            },
            witness: {
                parentSessionId: message.info.sessionID,
                parentMessageId: row.id,
                partId: first.id,
                childSessionId: childID,
                sourceTaskCallId: launch.callID,
                canonicalTextSha256: createHash("sha256").update(first.text).digest("hex"),
                pairing: "one-to-one",
                trustBoundary: "cooperative-plugin",
            },
        })
    }
    return outcomes
}

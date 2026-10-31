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
    type Launch = {
        notificationID?: string
        childID?: string
        callID: string
        parent: string
    }
    // A present callback keeps its exact claim. In a cold fork the inherited
    // notification ID names no child row, so the unique v1 child-ID proof applies.
    const callbackIDs = new Set(
        messages.flatMap((message) => {
            const row = message.host?.row
            return row && asyncCallbackOf(row) ? [row.id] : []
        }),
    )
    const exact = new Map<string, Set<Launch>>(),
        fallback = new Map<string, Set<Launch>>()
    const add = (index: Map<string, Set<Launch>>, key: string, launch: Launch) => {
        if (!index.has(key)) index.set(key, new Set())
        index.get(key)!.add(launch)
    }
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
                if (launch) {
                    const pending = {
                        ...launch,
                        callID: part.callID,
                        parent: message.info.sessionID,
                    }
                    if (pending.notificationID !== undefined)
                        add(exact, pending.notificationID, pending)
                    if (
                        pending.childID &&
                        (pending.notificationID === undefined ||
                            !callbackIDs.has(pending.notificationID))
                    )
                        add(fallback, pending.childID, pending)
                }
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
        const claim = exact.get(callback.notificationID)
        const candidates = claim?.size
            ? claim
            : callback.childID
              ? fallback.get(callback.childID)
              : undefined
        if (candidates?.size !== 1) {
            reject("unpaired-none-or-ambiguous")
            continue
        }
        const launch = candidates.values().next().value!,
            childID = launch.childID ?? callback.childID
        if (
            !childID ||
            (callback.childID !== undefined && callback.childID !== childID) ||
            launch.parent !== message.info.sessionID
        ) {
            reject("callback-source-mismatch")
            continue
        }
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
        if (launch.notificationID !== undefined) exact.get(launch.notificationID)?.delete(launch)
        if (launch.childID) fallback.get(launch.childID)?.delete(launch)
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

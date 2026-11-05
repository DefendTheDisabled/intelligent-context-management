import type { AuthoredMutationKey, CommitBoundary, ToolRevision, WithParts } from "./types"
import { computeOrderedPartIdsFingerprint } from "./fingerprints"

/** Address evidence for pure graph projection, not a host fork callback or custody writer. */
export interface SessionForkInfo {
    sourceSessionID: string
    targetSessionID: string
    forkPoint?: string
    messageIDMap: Record<string, string>
    partIDMap: Record<string, string>
    copiedCallIDs: string[]
}

export interface ForkTargetIndex {
    ordinalById: Map<string, number>
    createdById: Map<string, number | undefined>
    partsById: Map<string, readonly any[]>
}

/** Addresses translate through the maps; positional evidence comes from target raw. */
export function buildForkTargetIndex(targetMessages: WithParts[]): ForkTargetIndex {
    const ordinalById = new Map<string, number>()
    const createdById = new Map<string, number | undefined>()
    const partsById = new Map<string, readonly any[]>()
    for (let ordinal = 0; ordinal < targetMessages.length; ordinal++) {
        const msg = targetMessages[ordinal]
        const id = msg?.info?.id
        if (typeof id !== "string" || !id) continue
        ordinalById.set(id, ordinal)
        createdById.set(id, msg.info.time?.created)
        partsById.set(id, Array.isArray(msg.parts) ? msg.parts : [])
    }
    return { ordinalById, createdById, partsById }
}

export function remapRevision(
    revision: ToolRevision,
    input: SessionForkInfo,
    target: ForkTargetIndex,
): ToolRevision | null {
    const commit = remapCommitBoundary(revision.commit, input, target)
    if (!commit) return null
    if (!revision.authoredKey) return { ...revision, commit }
    const authoredKey = remapAuthoredKey(revision.authoredKey, input, target)
    // Stripping an unmappable post-v4 key would forge a migrated legacy baseline.
    if (!authoredKey) return null
    return { ...revision, commit, authoredKey }
}

export function remapCommitBoundary(
    commit: CommitBoundary,
    input: SessionForkInfo,
    target: ForkTargetIndex,
): CommitBoundary | null {
    switch (commit.kind) {
        case "legacy-unanchored":
            return commit
        case "legacy-message": {
            const messageId = input.messageIDMap[commit.messageId]
            return messageId ? { ...commit, messageId } : null
        }
        case "tool-call": {
            const messageId = input.messageIDMap[commit.messageId]
            if (!messageId) return null
            // CB-5 resolves the target's actual part by the unchanged call ID.
            const partId = resolveTargetToolPartId(target, messageId, commit.callId)
            return partId ? { ...commit, messageId, partId } : null
        }
        case "after-part": {
            const messageId = input.messageIDMap[commit.messageId]
            if (!messageId) return null
            const partId = resolveMappedPartId(target, messageId, commit.partId, input)
            return partId ? { ...commit, messageId, partId } : null
        }
        case "request-tail": {
            const messageId = input.messageIDMap[commit.messageId]
            if (!messageId) return null
            const parts = target.partsById.get(messageId)
            if (!parts) return null
            const tailPartId = resolveMappedPartId(target, messageId, commit.tailPartId, input)
            if (!tailPartId) return null
            const tailPartIndex = parts.findIndex((part) => part?.id === tailPartId)
            if (tailPartIndex < 0) return null
            const through = parts.slice(0, tailPartIndex + 1).map((part) => part?.id)
            if (through.some((id) => typeof id !== "string" || !id)) return null
            return {
                ...commit,
                messageId,
                messageCreatedAt: target.createdById.get(messageId) ?? 0,
                tailPartId,
                tailPartIndex,
                orderedPartIdsFingerprint: computeOrderedPartIdsFingerprint(through as string[]),
            }
        }
    }
}

export function remapAuthoredKey(
    key: AuthoredMutationKey,
    input: SessionForkInfo,
    target: ForkTargetIndex,
): AuthoredMutationKey | null {
    const messageId = input.messageIDMap[key.messageId]
    if (!messageId) return null
    const messageOrdinal = target.ordinalById.get(messageId)
    if (messageOrdinal === undefined) return null
    const parts = target.partsById.get(messageId) ?? []
    // Authoring calls need not belong to the set of managed-output copiedCallIDs.
    const partIndex = parts.findIndex((part) => part?.type === "tool" && part?.callID === key.callId)
    if (partIndex < 0) return null
    const partId = parts[partIndex]?.id
    if (typeof partId !== "string" || !partId) return null
    return {
        messageOrdinal,
        messageCreatedAt: target.createdById.get(messageId) ?? 0,
        messageId,
        partIndex,
        partId,
        callId: key.callId,
    }
}

function resolveTargetToolPartId(target: ForkTargetIndex, messageId: string, callId: string): string | null {
    const part = (target.partsById.get(messageId) ?? []).find(
        (candidate) => candidate?.type === "tool" && candidate?.callID === callId,
    )
    const partId = part?.id
    return typeof partId === "string" && partId ? partId : null
}

/** Boundaries without a call ID use the supplied part map, checked against target raw. */
function resolveMappedPartId(
    target: ForkTargetIndex,
    messageId: string,
    sourcePartId: string,
    input: SessionForkInfo,
): string | null {
    const mapped = input.partIDMap[sourcePartId]
    if (!mapped) return null
    const parts = target.partsById.get(messageId) ?? []
    return parts.some((part) => part?.id === mapped) ? mapped : null
}

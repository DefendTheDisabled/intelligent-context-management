import { ToolParameterEntry } from "../state"
import { extractParameterKey } from "../messages/utils"
import { countTokens } from "../token-utils"

export function countDistillationTokens(distillation?: string[]): number {
    if (!distillation || distillation.length === 0) return 0
    return countTokens(distillation.join("\n"))
}

export function formatExtracted(distillation?: string[]): string {
    if (!distillation || distillation.length === 0) {
        return ""
    }
    let result = `\n\n▣ Extracted`
    for (const finding of distillation) {
        result += `\n───\n${finding}`
    }
    return result
}

export function formatStatsHeader(totalTokensManaged: number, manageTokenCounter: number): string {
    const totalTokensManagedStr = `~${formatTokenCount(totalTokensManaged + manageTokenCounter)}`
    return [`▣ ICM | ${totalTokensManagedStr} managed total`].join("\n")
}

export function formatTokenCount(tokens: number, includeSuffix: boolean = true): string {
    let formatted: string
    if (tokens >= 1000) {
        formatted = `${(tokens / 1000).toFixed(1)}K`.replace(".0K", "K")
    } else {
        formatted = tokens.toString()
    }

    return includeSuffix ? `${formatted} tokens` : formatted
}

export function truncateMiddle(str: string, maxLen: number = 60): string {
    if (str.length <= maxLen) return str
    if (maxLen <= 0) return ""

    const marker = "…"
    if (maxLen <= marker.length) return marker.slice(0, maxLen)

    const available = maxLen - marker.length
    const separatorIndex = Math.max(str.lastIndexOf("/"), str.lastIndexOf("\\"))
    const filenameLength = separatorIndex === -1 ? 0 : str.length - separatorIndex - 1
    const filenameTailLength = filenameLength > 0 ? filenameLength + 1 : 0
    const tailLen = Math.min(
        Math.max(Math.floor(available / 2), filenameTailLength),
        available - 1,
    )
    const headLen = available - tailLen

    return str.slice(0, headLen) + marker + str.slice(str.length - tailLen)
}

export function formatProgressBar(
    total: number,
    start: number,
    end: number,
    width: number = 20,
): string {
    if (total <= 0) return `│${" ".repeat(width)}│`

    const startIdx = Math.floor((start / total) * width)
    const endIdx = Math.min(width - 1, Math.floor((end / total) * width))

    let bar = ""
    for (let i = 0; i < width; i++) {
        if (i >= startIdx && i <= endIdx) {
            bar += "░"
        } else {
            bar += "█"
        }
    }

    return `│${bar}│`
}

export function shortenPath(input: string, workingDirectory?: string): string {
    const inPathMatch = input.match(/^(.+) in (.+)$/)
    if (inPathMatch) {
        const prefix = inPathMatch[1]
        const pathPart = inPathMatch[2]
        const shortenedPath = shortenSinglePath(pathPart, workingDirectory)
        return `${prefix} in ${shortenedPath}`
    }

    return shortenSinglePath(input, workingDirectory)
}

function shortenSinglePath(path: string, workingDirectory?: string): string {
    if (workingDirectory) {
        if (path.startsWith(workingDirectory + "/")) {
            return path.slice(workingDirectory.length + 1)
        }
        if (path === workingDirectory) {
            return "."
        }
    }

    return path
}

export function formatManagedItemsList(
    managedToolIds: string[],
    toolMetadata: Map<string, ToolParameterEntry>,
    workingDirectory?: string,
): string[] {
    const lines: string[] = []

    for (const id of managedToolIds) {
        const metadata = toolMetadata.get(id)

        if (metadata) {
            const paramKey = extractParameterKey(metadata.tool, metadata.parameters)
            if (paramKey) {
                // Use 60 char limit to match notification style
                const displayKey = truncateMiddle(shortenPath(paramKey, workingDirectory), 60)
                lines.push(`→ ${metadata.tool}: ${displayKey}`)
            } else {
                lines.push(`→ ${metadata.tool}`)
            }
        }
    }

    const knownCount = managedToolIds.filter((id) => toolMetadata.has(id)).length
    const unknownCount = managedToolIds.length - knownCount

    if (unknownCount > 0) {
        lines.push(`→ (${unknownCount} tool${unknownCount > 1 ? "s" : ""} with unknown metadata)`)
    }

    return lines
}

/**
 * Per-target item lines for the extract-distill toolbox output (§1.3.8). Mirrors
 * formatManagedItemsList: renders tool + file/param key (via metadata) plus the target's
 * description and before/after token sizes. Falls back to the compound ref when metadata is unavailable.
 *
 * CP-040 §3.5.2 — `callID` is OPTIONAL because an async-callback region has none. The absence is
 * TYPED rather than encoded as a sentinel: passing `""` would reach `toolMetadata.get("")`, miss,
 * and land on the same fallback by accident, storing a falsehood in the object to get there. An
 * absent `callID` says what is true, and the ref fallback below is then the region's DESIGNED
 * rendering rather than a coincidence — `msg0042-task_result` is already the form the agent typed
 * and reads back (§4.2), so there is nothing for metadata to add.
 *
 * This is per-target and does NOT aggregate, which is why the fallback is safe here and is not in
 * `formatManagedItemsList` — that one folds every metadata-less entry into a single trailing
 * "(N tools with unknown metadata)" line, so a region routed there would be counted as a
 * metadata-less TOOL and vanish into the aggregate.
 */
export function formatDistilledItemsList(
    successes: {
        ref: string
        callID?: string
        description: string
        tokensSaved: number
        originalTokens: number
        replacementTokens: number
    }[],
    toolMetadata: Map<string, ToolParameterEntry>,
    workingDirectory?: string,
): string[] {
    const lines: string[] = []
    for (const s of successes) {
        const tokenRangeStr = `~${formatTokenCount(s.originalTokens, false)} → ~${formatTokenCount(s.replacementTokens)}`
        const metadata = s.callID === undefined ? undefined : toolMetadata.get(s.callID)
        if (metadata) {
            const paramKey = extractParameterKey(metadata.tool, metadata.parameters)
            const label = paramKey
                ? `${metadata.tool}: ${truncateMiddle(shortenPath(paramKey, workingDirectory), 60)}`
                : metadata.tool
            lines.push(`→ ${label} (${s.description}): ${tokenRangeStr}`)
        } else {
            lines.push(`→ ${s.ref} (${s.description}): ${tokenRangeStr}`)
        }
    }
    return lines
}

export function formatPruningResultForTool(
    prunedIds: string[],
    toolMetadata: Map<string, ToolParameterEntry>,
    workingDirectory?: string,
): string {
    const lines: string[] = []
    lines.push(`Context management complete. Pruned ${prunedIds.length} tool outputs.`)
    lines.push("")

    if (prunedIds.length > 0) {
        lines.push(`Semantically pruned (${prunedIds.length}):`)
        lines.push(...formatManagedItemsList(prunedIds, toolMetadata, workingDirectory))
    }

    return lines.join("\n").trim()
}

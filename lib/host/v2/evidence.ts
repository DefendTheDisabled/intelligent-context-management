import type { Message, Part, ToolPart, UserMessage } from "@opencode-ai/sdk/v2"
import type { WithParts } from "../../state/types"
import type { CoreViewRow } from "./records/types"
import { shellResultSpan, USER_SHELL_PREFIX, type ShellResultSpan } from "./shell-rows"
import { dropsReasoning, replayExcluded } from "./replay"
import { lazyLeaf, markUnloaded, unloadedLeaves, type MissLedger } from "./row-index"

/** Decoded raw-row vocabulary. No selection, replay, storage or stock fallback here. */
export interface StoredRow {
    readonly id: string
    readonly type: string
    readonly time?: { readonly created?: unknown; readonly completed?: unknown }
    readonly metadata?: Record<string, unknown>
    readonly [field: string]: unknown
}

export const object = (value: unknown): value is Record<string, any> =>
    value !== null && typeof value === "object" && !Array.isArray(value)

/** The native host's marker grammar, not v1's permissive legacy-marker reader. */
export function nativeNoticeMarker(row: StoredRow) {
    const marker = row.type === "synthetic" && row.metadata?.stored_notice
    return object(marker) &&
        typeof marker.producer === "string" && marker.producer.length > 0 &&
        typeof marker.key === "string" && marker.key.length > 0 &&
        (marker.kind === "event" || marker.kind === "context")
        ? { producer: marker.producer, key: marker.key, kind: marker.kind as "event" | "context" }
        : undefined
}

/** Effect DateTime.Utc exposes epochMilliseconds; encoded fixtures use numbers. */
export const millis = (value: unknown): number => {
    if (typeof value === "number") return value
    if (object(value) && typeof value.epochMilliseconds === "number") return value.epochMilliseconds
    throw new Error("ICM raw row has an unsupported timestamp")
}
export interface MappedRows {
    readonly messages: WithParts[]
    readonly bySeq: ReadonlyMap<number, WithParts>
    readonly rowByID: ReadonlyMap<string, CoreViewRow>
    readonly shells: Map<string, ShellResultSpan>
    readonly companions: ReadonlyMap<string, string>
    readonly skippedCompanions: ReadonlySet<number>
    readonly unparsedShells: readonly string[]
    /** Request-local source facts for Core's carrier-anchor settlement rule. */
    readonly unsettled: ReadonlySet<string>
}
// C0 validate.ts::settled: completion alone is insufficient while a tool is running.
function settledAnchor(row: StoredRow): boolean {
    // Decoded Core bodies already satisfy the host's per-type field schema.
    const content = row.content as readonly { type: string; state: { status: string } }[]
    if (row.type === "assistant")
        return (
            row.time?.completed !== undefined &&
            content.every(
                (item) =>
                    item.type !== "tool" || ["completed", "error"].includes(item.state.status),
            )
        )
    return (row.type !== "shell" && row.type !== "compaction") || row.status !== "running"
}
const zero = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
const base = (sessionID: string, row: StoredRow) => ({ sessionID, messageID: row.id })
const text = (
    sessionID: string,
    row: StoredRow,
    index: string | number,
    value: string,
    synthetic = false,
): Part => ({
    ...base(sessionID, row),
    id: `${row.id}#${index}`,
    type: "text",
    text: value,
    ...(synthetic ? { synthetic: true } : {}),
})
const info = (sessionID: string, row: StoredRow): UserMessage => ({
    id: row.id,
    sessionID,
    role: "user",
    time: { created: millis(row.time!.created) },
    agent: "",
    model: { providerID: "", modelID: "" },
})

/** Cost fix S2: an index skeleton's tool part. Each unloaded leaf of the mapped state is a lazy
 * accessor (`row-index.ts`), so mapping reads no body, and a later read of an unloaded leaf is a
 * recorded miss. Key order and every loaded value are exactly `tool`'s below. */
function skeletonTool(sessionID: string, row: StoredRow, item: any, index: number, missing: readonly string[],
    ledger?: MissLedger): ToolPart {
    const state = item.state
    const unloaded = new Set(missing)
    const time = {
        start: millis(item.time?.ran ?? item.time?.created ?? row.time!.created),
        end: millis(item.time?.completed ?? row.time!.completed ?? row.time!.created),
    }
    const field = (name: string) => `content.${index}.state.${name}`
    const lazy = (target: Record<string, unknown>, key: string, leaf: string, placeholder: () => unknown) =>
        lazyLeaf(target, key, row.id, field(leaf), placeholder, ledger)
    const fields: string[] = []
    let mapped: Record<string, unknown>
    if (state.status === "pending") {
        mapped = { status: "pending", input: {}, raw: "" }
        if (unloaded.has("input")) { lazy(mapped, "raw", "input", () => ""); fields.push("state.raw") }
    } else {
        mapped = { input: undefined, metadata: undefined, time }
        if (unloaded.has("input")) { lazy(mapped, "input", "input", () => ({})); fields.push("state.input") }
        else mapped.input = {}
        const metadataLoaded = !unloaded.has("metadata") && (state.status !== "error" || !unloaded.has("content"))
        if (state.status === "completed") {
            Object.assign(mapped, { status: "completed", output: "", title: "", attachments: [] })
            if (unloaded.has("content")) {
                lazy(mapped, "output", "content", () => "")
                lazy(mapped, "attachments", "content", () => [])
                fields.push("state.output", "state.attachments")
            }
        } else if (state.status === "error") {
            Object.assign(mapped, { status: "error", error: state.error.message })
        } else Object.assign(mapped, { status: "running", time: { start: time.start } })
        if (metadataLoaded) mapped.metadata = state.status === "error"
            ? { ...(state.error.type === "tool.interrupted" ? { interrupted: true } : {}), icmErrorContent: "", icmErrorAttachments: [] }
            : {}
        else { lazy(mapped, "metadata", unloaded.has("metadata") ? "metadata" : "content", () => ({})); fields.push("state.metadata") }
    }
    const part = {
        ...base(sessionID, row),
        id: `${row.id}#${index}`,
        type: "tool",
        callID: item.id,
        tool: item.name,
        state: mapped,
        ...(item.executed === true ? { metadata: { providerExecuted: true } } : {}),
    }
    markUnloaded(part, fields)
    markUnloaded(mapped, fields)
    return part as unknown as ToolPart
}

function tool(sessionID: string, row: StoredRow, item: any, index: number, ledger?: MissLedger): ToolPart {
    const state = item.state
    const missing = unloadedLeaves(state)
    if (missing?.length) return skeletonTool(sessionID, row, item, index, missing, ledger)
    const content: any[] = state.content ?? []
    const output = content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n\n")
    const attachments = content.flatMap((part, n) =>
        part.type === "file"
            ? [
                  {
                      ...base(sessionID, row),
                      id: `${row.id}#${index}#${n}`,
                      type: "file",
                      mime: part.mime,
                      url: part.uri,
                      ...(part.name ? { filename: part.name } : {}),
                  },
              ]
            : [],
    )
    const time = {
        start: millis(item.time?.ran ?? item.time?.created ?? row.time!.created),
        end: millis(item.time?.completed ?? row.time!.completed ?? row.time!.created),
    }
    const common = { input: state.input ?? {}, metadata: state.metadata ?? {}, time }
    const mapped =
        state.status === "completed"
            ? { ...common, status: "completed", output, title: "", attachments }
            : state.status === "error"
              ? {
                    ...common,
                    status: "error",
                    error: state.error.message,
                    metadata: {
                        ...common.metadata,
                        ...(state.error.type === "tool.interrupted" ? { interrupted: true } : {}),
                        icmErrorContent: output,
                        icmErrorAttachments: attachments,
                    },
                }
              : state.status === "running"
                ? { ...common, status: "running", time: { start: time.start } }
                : {
                      status: "pending",
                      input: {},
                      raw: typeof state.input === "string" ? state.input : "",
                  }
    return {
        ...base(sessionID, row),
        id: `${row.id}#${index}`,
        type: "tool",
        callID: item.id,
        tool: item.name,
        state: mapped,
        ...(item.executed === true ? { metadata: { providerExecuted: true } } : {}),
    } as ToolPart
}

export function mapRow(
    sessionID: string,
    row: StoredRow,
    shell?: ShellResultSpan,
    ledger?: MissLedger,
): WithParts | undefined {
    const user = (parts: Part[]): WithParts => ({ info: info(sessionID, row), parts })
    switch (row.type) {
        case "user": {
            const files = Array.isArray(row.files) ? row.files : []
            const skills = Array.isArray(row.skills) ? row.skills : []
            return user([
                ...skills.map((skill: any, n) => text(sessionID, row, n, skill.text, true)),
                text(sessionID, row, skills.length, String(row.text ?? "")),
                ...files.map(
                    (file: any, n): Part => ({
                        ...base(sessionID, row),
                        id: `${row.id}#${skills.length + n + 1}`,
                        type: "file",
                        mime: file.mime,
                        ...(file.name ? { filename: file.name } : {}),
                        url:
                            file.source?.type === "uri"
                                ? file.source.uri
                                : `data:${file.mime};base64,${file.data ?? ""}`,
                    }),
                ),
            ])
        }
        case "synthetic": {
            if (shell)
                return {
                    info: {
                        id: row.id,
                        sessionID,
                        role: "assistant",
                        time: { created: millis(row.time!.created) },
                        parentID: "",
                        modelID: "",
                        providerID: "",
                        mode: "",
                        agent: "",
                        path: { cwd: "", root: "" },
                        cost: 0,
                        tokens: zero,
                    },
                    parts: [
                        {
                            ...base(sessionID, row),
                            id: `${row.id}#shell`,
                            type: "tool",
                            tool: "shell",
                            callID: shell.callID,
                            state: {
                                status: "completed",
                                input: { command: shell.command },
                                output: String(row.text).slice(shell.bodyStart, shell.bodyEnd),
                                title: "",
                                time: {
                                    start: millis(row.time!.created),
                                    end: millis(row.time!.created),
                                },
                                metadata: { icmCounted: { head: shell.head, tail: shell.tail } },
                            },
                        } as ToolPart,
                    ],
                }
            const message = user([text(sessionID, row, 0, String(row.text ?? ""), true)])
            const notice = nativeNoticeMarker(row)
            if (notice) Object.assign(message.info, { notice })
            return message
        }
        case "skill":
            return user([text(sessionID, row, 0, String(row.text ?? ""))])
        case "location-switched":
            return user([
                text(
                    sessionID,
                    row,
                    0,
                    `The working directory has been changed to ${String((row.location as any)?.directory ?? "")}.`,
                ),
            ])
        case "assistant": {
            const model = row.model as any
            const parts: Part[] = [
                { ...base(sessionID, row), id: `${row.id}#step-start`, type: "step-start" },
            ]
            for (const [n, item] of (row.content as any[]).entries()) {
                if (item.type === "tool") parts.push(tool(sessionID, row, item, n, ledger))
                else if (item.type === "text" || item.type === "reasoning") {
                    const missing = unloadedLeaves(item)
                    if (!missing?.length) {
                        parts.push({
                            ...base(sessionID, row),
                            id: `${row.id}#${n}`,
                            type: item.type,
                            text: item.text,
                            ...(item.native !== undefined ? { metadata: { native: item.native } } : {}),
                        } as Part)
                        continue
                    }
                    // S2 skeleton: same keys and order; unloaded leaves are lazy accessors.
                    const part: Record<string, unknown> = { ...base(sessionID, row), id: `${row.id}#${n}`, type: item.type, text: undefined,
                        ...(missing.includes("native") ? { metadata: undefined } : {}) }
                    const fields: string[] = []
                    if (missing.includes("text")) {
                        lazyLeaf(part, "text", row.id, `content.${n}.text`, () => "", ledger)
                        fields.push("text")
                    }
                    if (missing.includes("native")) {
                        lazyLeaf(part, "metadata", row.id, `content.${n}.native`, () => ({}), ledger)
                        fields.push("metadata")
                    }
                    markUnloaded(part, fields)
                    parts.push(part as unknown as Part)
                }
            }
            if (row.time!.completed !== undefined)
                parts.push({
                    ...base(sessionID, row),
                    id: `${row.id}#step-finish`,
                    type: "step-finish",
                    reason: String(row.finish ?? ""),
                    cost: Number(row.cost ?? 0),
                    tokens: (row.tokens ?? zero) as any,
                })
            return {
                info: {
                    id: row.id,
                    sessionID,
                    role: "assistant",
                    time: {
                        created: millis(row.time!.created),
                        ...(row.time!.completed === undefined
                            ? {}
                            : { completed: millis(row.time!.completed) }),
                    },
                    parentID: "",
                    modelID: model.id,
                    providerID: model.providerID,
                    mode: String(row.agent),
                    agent: String(row.agent),
                    path: { cwd: "", root: "" },
                    tokens: row.tokens ?? zero,
                    cost: row.cost ?? 0,
                    ...(typeof row.finish === "string" ? { finish: row.finish } : {}),
                    ...(row.error
                        ? {
                              error: {
                                  name:
                                      (row.error as any).type === "aborted"
                                          ? "MessageAbortedError"
                                          : "UnknownError",
                                  data: { message: String((row.error as any).message ?? "") },
                              },
                          }
                        : {}),
                } as Message,
                parts,
            }
        }
        case "compaction": {
            if (row.status !== "completed") return undefined
            if (!object(row.native) || row.native.messages === undefined) {
                // R-68: the one Core ref is As. Core population/lifecycle already
                // own the marker's detection duties; no phantom user/ref/step.
                const summary = mapRow(sessionID, {
                    ...row,
                    type: "assistant",
                    agent: "compaction",
                    model: row.model ?? { providerID: "", id: "" },
                    content: [{ type: "text", text: String(row.summary ?? "") }],
                    time: { ...row.time, completed: row.time!.created },
                    finish: "stop",
                })!
                Object.assign(summary.info, { summary: true, finish: "stop" })
                summary.parts = summary.parts.filter((part) => part.type === "text")
                return summary
            }
            return user([
                {
                    ...base(sessionID, row),
                    id: `${row.id}#compaction`,
                    type: "compaction",
                    auto: row.reason === "auto",
                },
                text(sessionID, row, 0, String(row.summary ?? "")),
            ])
        }
        default:
            return undefined // Core's carried/control rows remain raw, never recreated by ICM.
    }
}

/** Native row metadata for policy observation; never a canonical-request rewrite. */
export function mapSourceRow(sessionID: string, row: StoredRow, shell?: ShellResultSpan, ledger?: MissLedger) {
    const mapped = mapRow(sessionID, row, shell, ledger)
    if (mapped) mapped.host = {
        row: {
            id: row.id,
            type: row.type,
            metadata: row.metadata,
            nativeWindow: row.type === "compaction" && object(row.native) && row.native.messages !== undefined,
            reasoningDropped: row.type === "assistant" && dropsReasoning(row),
            ...(replayExcluded(row) ? { replayExcluded: true as const } : {}),
            textPartID: `${row.id}#${row.type === "user" && Array.isArray(row.skills) ? row.skills.length : 0}`,
            ...(typeof row.description === "string" ? { description: row.description } : {}),
        },
    }
    return mapped
}

/**
 * Test-only guard for the policy view's copy-on-write contract (cost fix S1). Raw mapped rows are
 * shared, not cloned, by every consumer of a policy basis (render, valuation, withholding, CP-077
 * restore selection), so an in-place write into one would silently change the evidence the next
 * consumer reads. The test preload sets `ICM_TEST_RAW_FREEZE=1`, and every object `mapRows` creates
 * is then frozen: a writer throws instead of corrupting the basis. Objects shared with Core's
 * decoded rows (tool `input`, tool and row `metadata`, token records) are not ours to freeze.
 * Production never freezes: the flag is read once, and the call is a no-op without it.
 */
const RAW_FREEZE = process.env.ICM_TEST_RAW_FREEZE === "1"
export const rawFreezeActive = (): boolean => RAW_FREEZE
export function sealRawRows(messages: readonly WithParts[]): void {
    if (!RAW_FREEZE) return
    const freeze = (value: unknown) => {
        if (value && typeof value === "object") Object.freeze(value)
    }
    // S2: a skeleton's unloaded leaves are accessors; sealing reads data properties only.
    const data = (target: object, key: string): unknown => {
        const descriptor = Object.getOwnPropertyDescriptor(target, key)
        return descriptor && "value" in descriptor ? descriptor.value : undefined
    }
    for (const message of messages) {
        if (Object.isFrozen(message)) continue
        const info = message.info as unknown as Record<string, unknown>
        for (const key of ["time", "path", "error", "notice", "model"]) freeze(info[key])
        freeze(info)
        if (message.host) { freeze(message.host.row); freeze(message.host.request); freeze(message.host) }
        for (const part of message.parts) {
            const state = (part as { state?: Record<string, unknown> }).state
            if (state) {
                freeze(data(state, "time"))
                const attachments = data(state, "attachments")
                if (Array.isArray(attachments)) { attachments.forEach(freeze); freeze(attachments) }
                freeze(state)
            }
            freeze(data(part, "metadata"))
            freeze(part)
        }
        freeze(message.parts)
        freeze(message)
    }
}

export function mapRows(
    sessionID: string,
    rows: readonly StoredRow[],
    metadata: readonly CoreViewRow[],
    importedCompanions: readonly number[] = [],
    /** S2: ledger receives every read of an index skeleton's unloaded leaf (ow-index.ts). */
    options: { readonly seal?: boolean; readonly ledger?: MissLedger } = {},
): MappedRows {
    const rowByID = new Map(metadata.map((row) => [row.id, row]))
    const metadataBySeq = new Map(metadata.map((row) => [row.seq, row]))
    const bySeq = new Map<number, WithParts>()
    const shells = new Map<string, ShellResultSpan>()
    const companions = new Map<string, string>()
    const skippedCompanions = new Set(importedCompanions)
    const unparsedShells: string[] = []
    const unsettled = new Set<string>()
    const messages: WithParts[] = []
    for (const row of rows) {
        if (!settledAnchor(row)) unsettled.add(row.id)
        const rowMeta = rowByID.get(row.id as any)
        if (!rowMeta) throw new Error(`ICM raw read and view disagree on row ${row.id}`)
        const span = shellResultSpan(row, rows)
        if (span) shells.set(row.id, span)
        else if (
            row.type === "synthetic" &&
            row.metadata?.source === "shell" &&
            typeof row.text === "string" &&
            row.text.startsWith(USER_SHELL_PREFIX)
        )
            unparsedShells.push(row.id)
        const mapped = mapSourceRow(sessionID, row, span, options.ledger)
        if (!mapped) continue
        if (skippedCompanions.has(rowMeta.seq)) {
            const previous = metadataBySeq.get(rowMeta.seq - 1)
            const parent = previous && bySeq.get(previous.seq)
            if (
                row.type === "synthetic" &&
                rowMeta.ordinal === undefined &&
                previous?.type === "user" &&
                parent
            ) {
                parent.parts.push(...mapped.parts)
                bySeq.set(rowMeta.seq, parent)
                companions.set(previous.id, row.id)
                skippedCompanions.delete(rowMeta.seq)
                continue
            }
            // A revert or a fork ending at the user row may remove the listed partner.
        }
        bySeq.set(rowMeta.seq, mapped)
        messages.push(mapped)
    }
    // The policy view annotates request facts first and seals afterwards (`policy-view.ts`).
    if (options.seal !== false) sealRawRows(messages)
    return {
        messages,
        bySeq,
        rowByID,
        shells,
        companions,
        skippedCompanions,
        unparsedShells,
        unsettled,
    }
}

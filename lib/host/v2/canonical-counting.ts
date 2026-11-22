import type { LLMRequest, Message } from "@opencode/ai/effect"
import type { WithParts } from "../../state/types"
import type { OwnerHooks, Reading, LabelTemplate } from "./owner-contract"
import type { ShellResultSpan } from "./shell-rows"

export type Sources = Parameters<OwnerHooks["project"]>[0]["sources"]
export type AnchorResolver = (messages: readonly Message[], reading: Reading | undefined) => number
export interface CountingAddress {
    readonly row: string
    readonly callID?: string
    readonly item?: number
    readonly addressable: boolean
    readonly canonical: Message
}
export interface CountingView {
    readonly messages: WithParts[]
    readonly anchorIndex: number
    readonly addresses: ReadonlyMap<string, CountingAddress>
    readonly canonicalIndices: ReadonlyMap<string, readonly number[]>
}
const zero = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
const tool = (part: any): boolean => part.type === "tool-call" || part.type === "tool-result"
export function labelSuffix(text: unknown, template?: LabelTemplate | null, previous = false): string {
    // Total over unknown input: a canonical error value may carry a non-string diagnostic (C13 review #2).
    if (typeof text !== "string" || !template || (!template.emit && !previous) || !text.endsWith(template.close)) return ""
    const start = text.lastIndexOf(template.separator + template.open)
    if (start < 0) return ""
    const value = text.slice(start + template.separator.length + template.open.length, -template.close.length)
    const digits = value.startsWith(template.prefix) ? value.slice(template.prefix.length) : ""
    return /^\d+$/.test(digits) && (previous || digits.length >= template.minDigits) ? text.slice(start) : ""
}
export interface CountingOptions {
    readonly sessionID?: string
    readonly template?: LabelTemplate | null
    readonly shells?: ReadonlyMap<string, ShellResultSpan>
    readonly reasoning?: ReadonlyMap<string, number>
    readonly model?: { readonly providerID: string; readonly modelID: string }
    readonly evidence?: ReadonlyMap<string, WithParts>
    /** This view is Core's request before it appends row labels (the context hook's render copy), under a template that
     * emits them. Core then appends a trailing label to the reading's row, an assistant with no tool call that this
     * view carries (Core labels.ts `plan`, identity.ts `apply`), so the sent request holds R as at least that text. */
    readonly pendingLabels?: boolean
}

/** Policy has row IDs on assistants, not on non-hosted results. A repeated call
 * ID belongs to its nearest preceding call, never to every row with that ID. */
export const policyAnchor: AnchorResolver = (messages, reading) => {
    if (!reading) return -1
    let anchor = -1
    const calls = new Set<string>()
    for (let index = 0; index < messages.length; index++) {
        const message = messages[index]
        if (message.role === "assistant") {
            if (message.id === reading.assistantMessageID) {
                if (anchor !== -1) return -1
                anchor = index
                for (const part of message.content)
                    if (part.type === "tool-call") calls.add(part.id)
            } else if (anchor !== -1) {
                for (const part of message.content)
                    if (part.type === "tool-call") calls.delete(part.id)
            }
        } else if (anchor !== -1 && message.role === "tool" &&
            message.content.some((part) => part.type === "tool-result" && calls.has(part.id)))
            anchor = index
    }
    return anchor
}
export const transportAnchor = (sources: Sources): AnchorResolver => (messages, reading) => {
    if (!reading) return -1
    let anchor = -1
    for (let index = 0; index < messages.length; index++)
        if (sources.get(messages[index])?.row === reading.assistantMessageID) anchor = index
    return anchor
}

const resultState = (result: any, resultType?: string) => {
    if (resultType === "error" || result.type === "error") {
        const value = result.type === "error" ? result.value : result
        return {
        status: "error", error: value?.error?.message ?? (typeof value === "string" ? value : JSON.stringify(value?.error ?? value)),
        metadata: {
            icmErrorContent: (value?.content ?? []).filter((part: any) => part.type === "text")
                .map((part: any) => part.text).join("\n\n"),
            icmErrorAttachments: (value?.content ?? []).filter((part: any) => part.type === "file")
                .map((part: any) => ({ type: "file", mime: part.mime, filename: part.name, url: part.uri })),
        },
    } }
    // icmLabelJoin: what a row label Core appends to this result adds before the label in this view. Core appends a
    // label inline to a text result and as a new text item to a content result (identity.ts), which the join below
    // separates from any earlier text item (CP-ctx-087 C13 recheck).
    if (result.type === "content") {
        const texts = result.value.filter((part: any) => part.type === "text")
        return {
            status: "completed", input: {},
            output: texts.map((part: any) => part.text).join("\n\n"),
            attachments: result.value.filter((part: any) => part.type === "file").map((part: any) => ({
                type: "file", mime: part.mime, filename: part.name, url: part.uri,
            })),
            metadata: { icmLabelJoin: texts.length ? "\n\n" : "" },
        }
    }
    return { status: "completed", input: {}, output: result.type === "text" ?
        String(result.value) : JSON.stringify(result.value), attachments: [], metadata: { icmLabelJoin: "" } }
}

/** Lossless counting adapter, not an authority or a second transcript. This view
 * lives for one call. A call and its result become ONE v1 part, so input and the
 * tool/message framing are not charged once for each canonical half. */
export function canonicalCountingView(
    request: Pick<LLMRequest, "messages">, reading: Reading | undefined,
    resolveAnchor: AnchorResolver, sources?: Sources,
    options: CountingOptions = {},
): CountingView {
    const messages: WithParts[] = [], addresses = new Map<string, CountingAddress>()
    const indices = new Map<string, number[]>(), owners = new Map<string, WithParts>()
    type Call = { message: WithParts; part: any; row: string; addressable: boolean }
    const calls = new Map<string, Call>(), nearest = new Map<string, Call>()
    const canonicalAnchor = resolveAnchor(request.messages, reading)
    let readingUnit: WithParts | undefined, readingIndex = -1
    for (const [index, canonical] of request.messages.entries()) {
        const source = sources?.get(canonical)
        // User/system additions remain distinct even when the converter sources
        // them to an assistant row (e.g. snapshot recovery). They are not calls.
        const row = String(source?.row ?? canonical.id ?? `icm_count_${index}`)
        const shared = canonical.role === "assistant" || canonical.role === "tool"
        let message: WithParts | undefined
        if (canonical.role === "tool") {
            const first = canonical.content.find((part) => part.type === "tool-result")
            const matched = first?.type === "tool-result" ?
                (source ? calls.get(`${row}\0${first.id}`) : nearest.get(first.id)) : undefined
            if (matched && (!source || matched.row === row)) message = matched.message
            else if (source) message = owners.get(row)
        }
        if (!message) {
            const id = String(canonical.id ?? (owners.has(row) || (source && !shared) ? `${row}#unit-${index}` : row))
            message = {
                info: { id, role: shared ? "assistant" : "user", sessionID: options.sessionID ?? "", time: { created: index },
                    tokens: zero, providerID: "", modelID: "" } as any,
                parts: [],
            }
            messages.push(message)
            // A native v2 assistant row is one step (mapRow uses this same delimiter).
            // The reading row's tools were generated AFTER its measured input; retaining
            // this evidence also makes application valuation use v1's part-side rule.
            if (canonical.role === "assistant" && canonical.id === reading?.assistantMessageID)
                message.parts.push({ id: `${id}#step-start`, type: "step-start" } as any)
            if (shared) owners.set(row, message)
            indices.set(id, [])
        }
        indices.get(message.info.id)!.push(index)
        if (reading && canonical.role === "assistant" && canonical.id === reading.assistantMessageID &&
            (!sources || source?.row === reading.assistantMessageID)) { readingUnit = message; readingIndex = index }
        for (const [partIndex, part] of canonical.content.entries()) {
            const value = part as any
            const local = source && canonical.role !== "system" &&
                (canonical.id === source.row || canonical.role === "tool")
            const id = local && source.item !== undefined ? `${row}#${source.item}` :
                local && canonical.role === "user" && partIndex === 0 ? `${row}#0` :
                    `${message.info.id}#canonical-${index}-${partIndex}`
            if (tool(value)) {
                if (value.type === "tool-call") {
                    const mapped: any = { id, type: "tool", tool: value.name, callID: value.id,
                        metadata: { providerExecuted: value.providerExecuted === true },
                        state: { status: "running", input: value.input } }
                    message.parts.push(mapped)
                    const call = { message, part: mapped, row,
                        addressable: !!local && canonical.id === row && value.providerExecuted !== true }
                    calls.set(`${row}\0${value.id}`, call)
                    nearest.set(value.id, call)
                } else {
                    const matched = source ? calls.get(`${row}\0${value.id}`) : nearest.get(value.id)
                    const pair = matched?.message === message ? matched.part : undefined
                    const mapped = pair ?? { id, type: "tool", tool: value.name, callID: value.id,
                        metadata: { providerExecuted: value.providerExecuted === true } }
                    mapped.state = { ...resultState(value.result, value.resultType), input: pair?.state.input }
                    if (pair && source?.item !== undefined) mapped.id = `${row}#${source.item}`
                    if (mapped.state.status === "completed") mapped.state.metadata = {
                        ...mapped.state.metadata, icmFloorSuffix: labelSuffix(mapped.state.output, options.template),
                    }
                    // CP-ctx-087 C13: Core labels a local errored result inside error.message (CP-ocp-097 17.44).
                    // Recorded for application valuation only: an error result stays non-addressable below,
                    // so the floor never withholds errored content (R-35).
                    // Only a string message carries Core's label (identity.ts declines other payloads; C13 review #2).
                    else if (mapped.state.status === "error" && value.providerExecuted !== true && typeof mapped.state.error === "string") mapped.state.metadata = {
                        ...mapped.state.metadata, icmFloorSuffix: labelSuffix(mapped.state.error, options.template),
                    }
                    if (!pair) message.parts.push(mapped)
                    if (source) addresses.set(mapped.id, {
                        row, callID: value.id, item: source.item, canonical,
                        addressable: !!pair && matched!.addressable && source.item !== undefined &&
                            message.info.id === row && value.providerExecuted !== true &&
                            value.resultType !== "error" && mapped.state.status === "completed" &&
                            !mapped.state.attachments?.length,
                    })
                }
            } else if (value.type === "text" || value.type === "reasoning") {
                const payload = Object.values(value.providerMetadata ?? {}).find((entry: any) =>
                    typeof entry?.reasoningEncryptedContent === "string") as any
                message.parts.push({ id, type: value.type, text: value.text ?? "",
                    ...(value.type === "text" ? { metadata: { icmFloorSuffix: labelSuffix(value.text ?? "", options.template) } } : {}),
                    ...(payload ? { metadata: { openai: payload } } : {}) } as any)
                if (local && value.type === "text" && !value.metadata?.attachment)
                    addresses.set(id, { row, item: source?.item, canonical, addressable: canonical.role === "user" })
            } else if (value.type === "media") {
                message.parts.push({ id, type: "file", mime: value.media.mediaType ?? value.media.source?.mediaType,
                    filename: value.filename, url: value.media.source?.type === "url" ?
                        value.media.source.url : "" } as any)
            } else if (value.type === "compaction" && typeof value.text === "string")
                message.parts.push({ id, type: "text", text: value.text } as any)
        }
        const shell = options.shells?.get(row)
        if (shell && canonical.role === "user" && canonical.id === row && canonical.content.length === 1 && canonical.content[0].type === "text") {
            const text = canonical.content[0].text, suffix = labelSuffix(text, options.template)
            if (text.startsWith(shell.head) && text.slice(0, text.length - suffix.length).endsWith(shell.tail)) {
                const id = `${row}#shell`
                addresses.delete(`${row}#0`)
                message.info.role = "assistant"
                message.parts = [{ id, type: "tool", tool: "shell", callID: shell.callID, state: {
                    status: "completed", input: { command: shell.command },
                    output: text.slice(shell.head.length, text.length - shell.tail.length - suffix.length),
                    metadata: { icmCounted: { head: shell.head, tail: shell.tail + suffix }, icmFloorSuffix: suffix },
                } } as any]
                addresses.set(id, { row, canonical, addressable: true, callID: shell.callID })
            }
        }
    }
    // The canonical last-source position is NOT a measured user anchor. R's
    // actual assistant/tool unit starts growth; auxiliary messages after its
    // first member remain post-R even when inserted before its paired result.
    // R anchors on what the sent request carries of it: a tool or non-blank text (its row label included), never on a
    // message merely sourced to R's row. A render copy has no labels yet; under an emitting template Core will label
    // R, so R anchors there as it will in the request sent, even when it ended its turn on reasoning alone (status
    // inflation, b6f2549) or converted to Core's empty placeholder. Its reasoning is not the evidence: a provider
    // adapter can still drop it. Core strips a placeholder with only placeholders after it, so that one is absent.
    // Core puts the row's label on the LAST message it converted from the row: after an idless user message (the
    // snapshot-recovery notice Core emits from the same row, to-llm-message.ts) the label lands there, not on R, so
    // where such a message follows R its recipient is not established and R does not anchor on the label.
    const original = request.messages[readingIndex], following = request.messages[readingIndex + 1]
    const labelled = !!options.pendingLabels && !!readingUnit && !(following?.role === "user" && following.id === undefined) &&
        (original?.content.length !== 0 ||
            request.messages.slice(readingIndex + 1).some((message) => message.role !== "assistant" || message.content.length > 0))
    const anchor = canonicalAnchor >= 0 && readingUnit && (labelled || readingUnit.parts.some((part) =>
        part.type === "tool" || (part.type === "text" && part.text.trim().length > 0))) ? readingUnit : undefined
    const position = (unit: WithParts) => unit === anchor ? indices.get(unit.info.id)![0] : indices.get(unit.info.id)!.at(-1)!
    messages.sort((left, right) => position(left) - position(right))
    const anchorIndex = anchor ? messages.indexOf(anchor) : -1
    for (const message of messages) {
        const evidence = options.evidence?.get(message.info.id)
        if (evidence) {
            message.info = { ...evidence.info }
            message.host = evidence.host
            for (const part of message.parts) if (part.type === "tool") {
                const source = evidence.parts.find((item) => item.type === "tool" && item.callID === part.callID)
                if (source?.type === "tool") (part.state as any).metadata = { ...(source.state as any).metadata, ...(part.state as any).metadata }
            }
        }
        const encrypted = message.parts.some((part: any) => part.metadata?.openai?.reasoningEncryptedContent)
        if (!encrypted || !options.model) continue
        Object.assign(message.info, options.model)
        const amount = options.reasoning?.get(message.info.id)
        if (amount !== undefined) message.parts.push({ id: `${message.info.id}#usage`, type: "step-finish", tokens: { ...zero, reasoning: amount } } as any)
    }
    return { messages, anchorIndex, addresses, canonicalIndices: indices }
}

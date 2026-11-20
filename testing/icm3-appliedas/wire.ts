// Author: Associate-Opus (ses_e06e963ecffe95injinxJX8EAL) 2026-11-20T07:23-06:00
// CP-ctx-088 native gates: read history tool calls and their results out of a provider request body, per protocol, exactly as
// the protocol carries them. Used by the fake provider (reject mode) and by the driver's wire assertions. No product imports.
export type Protocol = "openai-chat" | "anthropic-messages" | "openai-responses" | "gemini"
export type WireCall = {
    protocol: Protocol
    name: string
    callId: string
    itemId?: string
    /** The input exactly as the protocol carries it: a JSON string for chat/Responses, an object for Anthropic/Gemini. */
    raw: unknown
    /** Its decoded value (undefined if a string did not parse). */
    args: any
    position: number
}
export type WireResult = { protocol: Protocol; callId: string; isError?: boolean; text: string; position: number }

const parse = (value: unknown) => {
    if (typeof value !== "string") return value
    try { return JSON.parse(value) } catch { return undefined }
}
const flat = (value: any): string => typeof value === "string" ? value : Array.isArray(value)
    ? value.map((part) => typeof part === "string" ? part : part?.text ?? (part?.content !== undefined ? flat(part.content) : "")).join("\n")
    : value && typeof value === "object" ? JSON.stringify(value) : ""

/** For Responses, `input` is the item list (a reconstructed full list for an incremental WebSocket step). */
export function wireOf(protocol: Protocol, body: any): { calls: WireCall[]; results: WireResult[] } {
    const calls: WireCall[] = [], results: WireResult[] = []
    let position = 0
    if (protocol === "openai-chat") {
        for (const message of body?.messages ?? []) {
            for (const call of message?.role === "assistant" ? message.tool_calls ?? [] : [])
                calls.push({ protocol, name: call?.function?.name, callId: call?.id, raw: call?.function?.arguments, args: parse(call?.function?.arguments), position: position++ })
            if (message?.role === "tool") results.push({ protocol, callId: message.tool_call_id, text: flat(message.content), position: position++ })
        }
    } else if (protocol === "anthropic-messages") {
        for (const message of body?.messages ?? []) for (const part of Array.isArray(message?.content) ? message.content : []) {
            if (part?.type === "tool_use") calls.push({ protocol, name: part.name, callId: part.id, raw: part.input, args: part.input, position: position++ })
            if (part?.type === "tool_result") results.push({ protocol, callId: part.tool_use_id, isError: part.is_error === true, text: flat(part.content), position: position++ })
        }
    } else if (protocol === "openai-responses") {
        for (const item of body?.input ?? []) {
            if (item?.type === "function_call") calls.push({ protocol, name: item.name, callId: item.call_id, itemId: item.id, raw: item.arguments, args: parse(item.arguments), position: position++ })
            if (item?.type === "function_call_output") results.push({ protocol, callId: item.call_id, text: flat(item.output), position: position++ })
        }
    } else {
        for (const content of body?.contents ?? []) for (const part of content?.parts ?? []) {
            if (part?.functionCall) calls.push({ protocol, name: part.functionCall.name, callId: part.functionCall.id, raw: part.functionCall.args, args: part.functionCall.args, position: position++ })
            if (part?.functionResponse) { const r = part.functionResponse.response
                results.push({ protocol, callId: part.functionResponse.id ?? part.functionResponse.name, text: typeof r?.content === "string" ? r.content : flat(r), position: position++ }) }
        }
    }
    return { calls, results }
}
/** CP-ctx-088 C1 shape: compress, top-level `applied_as`, no `content.summary`. */
export const isShaped = (call: WireCall) => call.name === "compress" && call.args && typeof call.args.applied_as === "string" &&
    !(call.args.content && typeof call.args.content === "object" && "summary" in call.args.content)
/** A local tool error as each wire carries it: Anthropic marks is_error; chat, Responses and Gemini carry Core's error JSON as the result text. */
export const resultErrored = (r: WireResult) => r.isError === true || (() => { try { const v = JSON.parse(r.text); return Boolean(v && typeof v === "object" && v.error) } catch { return false } })()
/** The fake's rejection target: an APPLIED (successfully answered) compress call shown in the C1 shape. A refused copy that
 * itself lacks `summary` stays raw under every policy and is the malformed failed-call class production already tolerates. */
export function appliedShaped(protocol: Protocol, body: any) {
    const { calls, results } = wireOf(protocol, body)
    return calls.filter((c) => isShaped(c) && results.some((r) => r.callId === c.callId && !resultErrored(r))).map((c) => c.callId)
}
/** CP-ctx-083 compress stub in `content.summary`. */
export const CP083_COMPRESS = /^\[this text is a placeholder stub; this call's summary was applied as block b\d+\]$/
export const isCp083 = (call: WireCall) => call.name === "compress" && typeof call.args?.content?.summary === "string" && CP083_COMPRESS.test(call.args.content.summary)
export const CP083_DISTILL = "[this text is a placeholder stub; the distillation was applied to this target]"
/** The serialized form the protocol carries, for byte assertions. */
export const rawText = (call: WireCall) => typeof call.raw === "string" ? call.raw : JSON.stringify(call.raw)

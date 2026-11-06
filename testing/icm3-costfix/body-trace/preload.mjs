// Author: Partner-OPUS 2026-11-06 — D1 design trace instrument (test-only, never production).
//
// Records every read of a body field (text, tool input/output/error/metadata/attachments/raw,
// file url) on the WithParts rows ICM 3.x maps from Core's raw bodies, classified by the row's
// presentation state in the same policy read: omitted (compressed away), outside (natively
// compacted), replaced (shown, but this field is replaced by an active Core record), presented
// (shown raw) or untagged (mapped by a path that never classified it). Each read is attributed
// to the first lib/ frames on its stack. structuredClone of traced rows is recorded as one copy
// event per row and its result is traced in turn, so reads on clones stay visible.
//
// Hooks (applied by apply-hooks.ps1, reverted after the run; never committed to lib/):
//   globalThis.__icmTraceMapped(mapped)              evidence.ts mapRows result
//   globalThis.__icmTraceTag(mapped, classify, view) policy-view.ts / cold-selection.ts
//   globalThis.__icmTracePlant(mapped)               optional positive-control read (ICM_TRACE_PLANT=1)
import { writeFileSync, appendFileSync } from "node:fs"

const OUT = process.env.ICM_TRACE_OUT
const ROOT = (process.env.ICM_TRACE_ROOT ?? process.cwd()).replace(/\\/g, "/").toLowerCase()
Error.stackTraceLimit = 40
const tags = new WeakMap() // message object -> tag
const sites = new Map() // `${site}\0${field}` -> Map<tag, Map<partIdx, count>>
const copies = new Map() // site -> Map<tag, count>
let suspended = 0
let tagSeq = 0

function frames() {
    const stack = new Error().stack.split("\n").slice(2)
    const out = []
    for (const line of stack) {
        const m = line.match(/at (?:(.*?) \()?(.*?):(\d+):\d+\)?$/)
        if (!m) continue
        const file = m[2].replace(/\\/g, "/").replace(/^file:\/\/\/?/, "")
        const lower = file.toLowerCase()
        if (lower.includes("/body-trace/")) continue
        const at = lower.indexOf("/lib/")
        if (at < 0) continue
        out.push(`${file.slice(at + 1)}:${m[3]} ${m[1] ?? "<anon>"}`)
        if (out.length >= 4) break
    }
    return out.join(" < ") || "<no lib frame>"
}

function record(tag, partIdx, field) {
    if (suspended) return
    const key = `${frames()}\0${field}`
    let byTag = sites.get(key)
    if (!byTag) sites.set(key, (byTag = new Map()))
    let byPart = byTag.get(tag)
    if (!byPart) byTag.set(tag, (byPart = new Map()))
    byPart.set(partIdx, (byPart.get(partIdx) ?? 0) + 1)
}

function trap(obj, key, tag, partIdx, field) {
    if (!obj || typeof obj !== "object" || !Object.prototype.hasOwnProperty.call(obj, key)) return
    const desc = Object.getOwnPropertyDescriptor(obj, key)
    if (!desc || desc.get || !desc.configurable) return
    let value = desc.value
    Object.defineProperty(obj, key, {
        enumerable: desc.enumerable,
        configurable: true,
        get() { record(tag, partIdx, field); return value },
        set(next) { value = next },
    })
}

function wrapMessage(message, tag) {
    if (!message || typeof message !== "object" || !Array.isArray(message.parts)) return
    tags.set(message, tag)
    message.parts.forEach((part, i) => {
        if (!part || typeof part !== "object") return
        if (part.type === "text" || part.type === "reasoning") trap(part, "text", tag, i, `${part.type}.text`)
        else if (part.type === "file") trap(part, "url", tag, i, "file.url")
        else if (part.type === "tool" && part.state && typeof part.state === "object") {
            for (const f of ["input", "output", "error", "metadata", "attachments", "raw"])
                trap(part.state, f, tag, i, `tool.${f}`)
        }
    })
}

// ---- write mode (ICM_TRACE_MODE=writes): who mutates the policy read's message objects ----
const WRITES = process.env.ICM_TRACE_MODE === "writes"
const writes = new Map() // `${label}\0${site}\0${what}` -> count
function noteWrite(label, what) {
    if (suspended) return
    const key = `${label}\0${frames()}\0${what}`
    writes.set(key, (writes.get(key) ?? 0) + 1)
}
const watched = new WeakSet()
function watchObject(obj, label, what) {
    if (!obj || typeof obj !== "object" || watched.has(obj) || Array.isArray(obj)) return
    watched.add(obj)
    for (const key of Object.keys(obj)) {
        const desc = Object.getOwnPropertyDescriptor(obj, key)
        if (!desc || desc.get || !desc.configurable) continue
        let value = desc.value
        Object.defineProperty(obj, key, { enumerable: desc.enumerable, configurable: true,
            get() { return value }, set(next) { if (next !== value) noteWrite(label, `${what}.${key}`); value = next } })
    }
}
function watchArray(holder, key, label, what) {
    const arr = holder[key]
    if (!Array.isArray(arr)) return
    holder[key] = new Proxy(arr, {
        set(t, p, v) { if (p !== "length" || v !== t.length) noteWrite(label, `${what}[${typeof p === "string" && /^\d+$/.test(p) ? "i" : String(p)}]`); t[p] = v; return true },
        deleteProperty(t, p) { noteWrite(label, `${what} delete`); delete t[p]; return true },
    })
}
globalThis.__icmTraceWrites = (messages, label, objectsOnly = false) => {
    if (!WRITES) return
    suspended++
    try {
        for (const message of messages) {
            if (!message || typeof message !== "object") continue
            watchObject(message.info, label, "info")
            if (message.host?.row) watchObject(message.host.row, label, "host.row")
            for (const part of message.parts ?? []) {
                watchObject(part, label, `part:${part.type}`)
                if (part.state && typeof part.state === "object") {
                    watchObject(part.state, label, `part:${part.type}.state`)
                    if (part.state.input && typeof part.state.input === "object") watchObject(part.state.input, label, `part:${part.type}.state.input`)
                    if (part.state.metadata && typeof part.state.metadata === "object") watchObject(part.state.metadata, label, `part:${part.type}.state.metadata`)
                }
            }
            if (!objectsOnly) watchArray(message, "parts", label, "parts")
            watchObject(message, label, "message")
        }
    } finally { suspended-- }
}
process.on("exit", () => {
    if (!OUT || !WRITES || !writes.size) return
    appendFileSync(OUT, [...writes].map(([key, n]) => {
        const [label, site, what] = key.split("\0")
        return JSON.stringify({ kind: "write", label, site, what, n, file: process.argv[1] })
    }).join("\n") + "\n")
})

globalThis.__icmTraceMapped = (mapped) => {
    if (WRITES) return
    for (const message of mapped.messages) {
        if (tags.has(message)) continue // a companion merge reuses its parent object
        wrapMessage(message, { n: ++tagSeq, id: message.info.id, state: "untagged", replaced: new Set(), label: "" })
    }
}

const replacedFieldOf = (record) =>
    record.field === "tool.output" ? ["tool.output", "tool.error", "tool.metadata", "tool.attachments"]
        : record.field === "tool.input" ? ["tool.input"] : ["text.text", "tool.output"]

globalThis.__icmTraceTag = (mapped, classify, view, label) => {
    if (WRITES) return
    suspended++
    try {
        const verdict = typeof classify === "function" && classify.length === 0 ? classify() : classify
        const replaced = new Map() // messageID -> [{callID?, partID?, fields}]
        for (const entry of view?.records ?? []) {
            if (entry.masked || entry.retired || entry.record?.kind !== "replace") continue
            const r = entry.record, list = replaced.get(r.target.messageID) ?? []
            list.push({ callID: r.target.callID, ordinal: r.target.ordinal, fields: replacedFieldOf(r) })
            replaced.set(r.target.messageID, list)
        }
        for (const message of mapped.messages) {
            const tag = tags.get(message)
            if (!tag) continue
            tag.state = verdict(message)
            tag.label = label
            for (const r of replaced.get(message.info.id) ?? [])
                message.parts.forEach((part, i) => {
                    const hit = r.callID !== undefined ? part.type === "tool" && part.callID === r.callID
                        : part.type === "text" && (r.ordinal === undefined
                            ? part.id === message.host?.row?.textPartID : part.id === `${message.info.id}#${r.ordinal}`)
                    if (hit) for (const f of r.fields) tag.replaced.add(`${i}:${f}`)
                })
        }
    } finally { suspended-- }
}

globalThis.__icmTracePlant = (mapped) => {
    if (process.env.ICM_TRACE_PLANT !== "1") return
    for (const message of mapped.messages) {
        const tag = tags.get(message)
        if (tag?.state !== "omitted") continue
        for (const part of message.parts) if (part.type === "tool" && part.state?.status === "completed") void part.state.output
    }
}

const originalClone = globalThis.structuredClone
globalThis.structuredClone = function tracedClone(value, options) {
    if (WRITES) return originalClone(value, options)
    const list = Array.isArray(value) ? value : value && tags.has(value) ? [value] : null
    if (!list || !list.some((m) => tags.has(m))) return originalClone(value, options)
    const site = frames()
    let byTag = copies.get(site)
    if (!byTag) copies.set(site, (byTag = new Map()))
    suspended++
    let out
    try { out = originalClone(value, options) } finally { suspended-- }
    const outs = Array.isArray(value) ? out : [out]
    list.forEach((m, i) => {
        const tag = tags.get(m)
        if (!tag) return
        byTag.set(tag, (byTag.get(tag) ?? 0) + 1)
        wrapMessage(outs[i], tag)
    })
    return out
}

function stateOf(tag, partIdx, field) {
    if (tag.state === "shown" && tag.replaced.has(`${partIdx}:${field}`)) return "replaced"
    return tag.state === "shown" ? "presented" : tag.state
}

process.on("exit", () => {
    if (!OUT) return
    const lines = []
    for (const [key, byTag] of sites) {
        const [site, field] = key.split("\0")
        const counts = {}, rows = {}
        for (const [tag, byPart] of byTag)
            for (const [partIdx, n] of byPart) {
                const s = `${tag.label || "-"}:${stateOf(tag, partIdx, field)}`
                counts[s] = (counts[s] ?? 0) + n
                ;(rows[s] ??= new Set()).add(tag.n)
            }
        lines.push(JSON.stringify({ kind: "read", site, field, counts,
            rows: Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, v.size])), file: process.argv[1] }))
    }
    for (const [site, byTag] of copies) {
        const counts = {}
        for (const [tag, n] of byTag) {
            const s = `${tag.label || "-"}:${tag.state === "shown" ? "presented" : tag.state}`
            counts[s] = (counts[s] ?? 0) + n
        }
        lines.push(JSON.stringify({ kind: "copy", site, counts, file: process.argv[1] }))
    }
    if (lines.length) appendFileSync(OUT, lines.join("\n") + "\n")
})

export type ClaudeProfileState = "validated" | "provisional"

export interface ClaudeModelRegistration {
    readonly apiModelId: string
    readonly state: ClaudeProfileState
    readonly bodyProfileId?: string
    readonly evidenceRef?: string
}

function immutableMap<K, V>(entries: readonly (readonly [K, V])[]): ReadonlyMap<K, V> {
    const source = new Map(entries)
    let result: ReadonlyMap<K, V>
    const view = {
        get size() { return source.size },
        get: (key: K) => source.get(key),
        has: (key: K) => source.has(key),
        entries: () => source.entries(),
        keys: () => source.keys(),
        values: () => source.values(),
        forEach: (callback: (value: V, key: K, map: ReadonlyMap<K, V>) => void, thisArg?: unknown) =>
            source.forEach((value, key) => callback.call(thisArg, value, key, result)),
        [Symbol.iterator]: () => source[Symbol.iterator](),
    }
    result = Object.freeze(view)
    return result
}

/** Qualification is independent of runtime availability. No family/alias inheritance. */
export const CLAUDE_MODEL_REGISTRATIONS: ReadonlyMap<string, ClaudeModelRegistration> = immutableMap<string, ClaudeModelRegistration>([
    ["claude-opus-5", Object.freeze({
        apiModelId: "claude-opus-5",
        state: "validated" as const,
        bodyProfileId: "selectedCtokV5Opus",
        evidenceRef: "Artifacts_Agents/research/2026-09-03_icm-claude-tokenizer-phase-b.md",
    })],
    ["claude-sonnet-5", Object.freeze({ apiModelId: "claude-sonnet-5", state: "provisional" as const })],
    ["claude-fable-5-1", Object.freeze({ apiModelId: "claude-fable-5-1", state: "provisional" as const })],
])

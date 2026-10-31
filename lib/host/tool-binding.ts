/**
 * CP-ctx-074 §2.7 - the host-tool semantic binding (B07).
 *
 * ICM's operation semantics (labels, protected-file paths, overflow recovery tiers) were written
 * against v1's tool vocabulary: `bash`, `task`, `apply_patch`, and `filePath` inputs. One table
 * maps each v2 tool to that vocabulary, so those algorithms run unchanged on either host. The
 * binding is consulted only at classification sites; ICM never rewrites provider-facing names or
 * inputs, and stored names stay what the host stored.
 *
 * The v1 binding is the identity. The v2 table is completed from source at both pins, stock
 * `68bc26b7da` (v2.1.4) and ACF `539ff105cd`/`ede71dcb74`: tool names and input schemas are identical there
 * (`packages/core/src/tool/plugin/*.ts`, `export const name`). Neither pin has a `list` tool.
 *
 * A v2 name that is not a native v2 tool but equals a v1 name with special v1 semantics (a plugin
 * or MCP tool called `bash`, `task` or `list`, say) is NOT given those semantics: it maps to a
 * `v2:`-prefixed token that can never be a registered tool name (U `tool.ts:311-312`), so every
 * v1 classifier treats it as an ordinary other tool.
 */

export type IcmToolKind =
    | "read-like"
    | "shell"
    | "write-like"
    | "task"
    | "skill"
    | "question"
    | "other"

type Parameters = Record<string, unknown>

export interface ToolBindingRow {
    kind: IcmToolKind
    /** The v1 name ICM's classifiers use for this tool. */
    semantic: string
    /** v1-vocabulary view of the input, for labels and protected-file paths. */
    view?: (input: Parameters) => Parameters
}

const filePathView = (input: Parameters): Parameters => {
    const { path, ...rest } = input
    return typeof path === "string" ? { ...rest, filePath: path } : input
}

/** Native v2 tools at both pins. Keys are registry (effective) names. */
export const V2_TOOL_BINDING: Readonly<Record<string, ToolBindingRow>> = {
    read: { kind: "read-like", semantic: "read", view: filePathView },
    grep: { kind: "read-like", semantic: "grep" },
    glob: { kind: "read-like", semantic: "glob" },
    shell: { kind: "shell", semantic: "bash" },
    edit: { kind: "write-like", semantic: "edit", view: filePathView },
    write: {
        kind: "write-like",
        semantic: "write",
        view: filePathView,
    },
    patch: { kind: "write-like", semantic: "apply_patch" },
    subagent: { kind: "task", semantic: "task" },
    skill: {
        kind: "skill",
        semantic: "skill",
        // v2 names the skill by `id`; v1's label reads `name`.
        view: (input) => (typeof input.id === "string" ? { ...input, name: input.id } : input),
    },
    question: { kind: "question", semantic: "question" },
}

/** v1 names whose v1 semantics a non-native v2 tool must not inherit. */
const V1_SPECIAL_NAMES = new Set([
    "bash",
    "task",
    "apply_patch",
    "multiedit",
    "list",
    "todoread",
    "codesearch",
    "lsp",
    "mcp_grep",
    "mcp_read",
])

const OTHER: ToolBindingRow = { kind: "other", semantic: "" }

/** The v2 row for a stored or executed tool name; non-native names are `other`. */
export function v2ToolRow(tool: string): ToolBindingRow {
    const row = Object.hasOwn(V2_TOOL_BINDING, tool) ? V2_TOOL_BINDING[tool] : undefined
    if (row) return row
    return { ...OTHER, semantic: V1_SPECIAL_NAMES.has(tool) ? `v2:${tool}` : tool }
}

export interface HostToolBinding {
    readonly host: "v1" | "v2"
    /** The v1-vocabulary name and parameters for ICM's classifiers. */
    view(tool: string, parameters: unknown): { tool: string; parameters: unknown }
}

export const V1_HOST_BINDING: HostToolBinding = {
    host: "v1",
    view: (tool, parameters) => ({ tool, parameters }),
}

export const V2_HOST_BINDING: HostToolBinding = {
    host: "v2",
    view(tool, parameters) {
        const row = v2ToolRow(tool)
        const viewed =
            row.view &&
            typeof parameters === "object" &&
            parameters !== null &&
            !Array.isArray(parameters)
                ? row.view(parameters as Parameters)
                : parameters
        return { tool: row.semantic, parameters: viewed }
    },
}

let active: HostToolBinding = V1_HOST_BINDING

/** The host entry selects its binding once at activation; v1 never calls this. */
export function setHostToolBinding(binding: HostToolBinding): () => void {
    const prior = active
    active = binding
    return () => {
        active = prior
    }
}

export function hostToolBinding(): HostToolBinding {
    return active
}

/** The v1-vocabulary view under the active host binding. Identity on v1. */
export function hostToolView(
    tool: string,
    parameters: unknown,
): { tool: string; parameters: unknown } {
    return active.view(tool, parameters)
}

/** Config accepts native v2 OR legacy semantic names. Stored names and logical names must
 * not share a normalizer: a plugin literally called `bash` has semantic `v2:bash`. */
export const semanticToolInList = (names: readonly string[], semantic: string): boolean =>
    names.some(
        (name) =>
            (active.host === "v2" ? (V2_TOOL_BINDING[name]?.semantic ?? name) : name) === semantic,
    )

export const configuredTool = (names: readonly string[], stored: string): boolean =>
    semanticToolInList(names, hostToolView(stored, undefined).tool)

export const hostToolIs = (stored: string, semantic: string): boolean =>
    hostToolView(stored, undefined).tool === semantic

// --- v2 tool-part predicates (stored rows, U `packages/schema/src/session-message.ts`) ---------

/** The stored assistant tool content shape these predicates read. */
export interface StoredToolContent {
    type: "tool"
    id: string
    name: string
    executed?: boolean
    state: { status: string; metadata?: unknown }
}

/**
 * CP-ctx-074 R2: hosted bodies cannot be replaced or tagged. The reader translates the host's
 * `executed` flag into v1's `metadata.providerExecuted`; all view consumers share this gate.
 * Whole-entry/row removal and counting remain independent.
 */
export function toolBodyEditable(part: {
    readonly metadata?: Readonly<Record<string, unknown>>
}): boolean {
    return part.metadata?.providerExecuted !== true
}

const record = (value: unknown): Record<string, unknown> | undefined =>
    typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined

/**
 * The async launch witness, mirroring the host's own (ACF `subagent-completion.ts:110-119`): a
 * completed `subagent` receipt whose metadata says `running`, excluding joins of a running child.
 */
export function asyncLaunchOf(
    part: StoredToolContent,
): { notificationID?: string; childID?: string } | undefined {
    if (part.type !== "tool" || v2ToolRow(part.name).kind !== "task") return undefined
    if (part.state.status !== "completed") return undefined
    const metadata = record(part.state.metadata)
    if (metadata?.status !== "running") return undefined
    if (metadata.receipt === "joined-async" || metadata.receipt === "joined-sync") return undefined
    return {
        ...(typeof metadata.notificationID === "string"
            ? { notificationID: metadata.notificationID }
            : {}),
        ...(typeof metadata.sessionID === "string" ? { childID: metadata.sessionID } : {}),
    }
}

/**
 * The async callback, mirroring the host's classification (U `subagent-completion.ts:37-44`, ACF
 * `:88-97`): a `synthetic` row whose metadata says `source: "subagent"` and is not a reply.
 */
export function asyncCallbackOf(row: {
    id: string
    type: string
    metadata?: unknown
}): { notificationID: string; childID?: string } | undefined {
    if (row.type !== "synthetic") return undefined
    const metadata = record(row.metadata)
    if (metadata?.source !== "subagent" || metadata.reply !== undefined) return undefined
    return {
        notificationID: row.id,
        ...(typeof metadata.childID === "string" ? { childID: metadata.childID } : {}),
    }
}

/**
 * The native shell executor, recognised by the result only it produces, not by name alone.
 * `execute.after` reports the registry name after the host resolves a request's renamed
 * definition back to its tool (U `tool.ts:273-277`), so a renamed native shell still reports
 * `shell`, its only name at both pins. A same-named replacement registered by another plugin is
 * refused unless its result carries the native shell's bounded-output metadata
 * (`metadata.truncated` boolean, U `tool/plugin/shell.ts:63-69,84-95`).
 */
export function isNativeShellResult(event: {
    tool: string
    status: string
    result?: { metadata?: unknown }
}): boolean {
    if (v2ToolRow(event.tool).kind !== "shell" || event.status !== "completed") return false
    return typeof record(event.result?.metadata)?.truncated === "boolean"
}

/**
 * CP-ctx-089: which serving routes bind the model's earlier reasoning to the conversation prefix,
 * so that an edit before that reasoning discards it. ICM's built-in mode choice gives these routes
 * `compact` where the user has not chosen a mode (`resolveEnrolledContextAwarenessPolicy`).
 *
 * Two providers document the binding:
 * - Anthropic: Claude 5.1 or later with thinking on checks each preserved thinking block against the
 *   content that preceded it. acf-opencode sends `prefix_mismatch_behavior: "drop_block"` on its
 *   Anthropic Messages and Bedrock Converse routes, so a failed block is dropped. The version test
 *   below is a copy of Core's (`packages/ai/src/protocols/utils/claude-model.ts`, `claudeVersion`
 *   and `supportsThinkingBlockBinding`, at release tag v2.2.5-acf.1).
 * - OpenAI: "Starting with 6.2, reasoning items with ... a modified conversation history (the prefix)
 *   will also be removed" (Reasoning guide, "Reasoning item removal across requests").
 *
 * Only the routes those statements cover count: Claude on the `anthropic` and `amazon-bedrock`
 * providers, GPT on `openai`. ICM sees the provider ID, not the protocol, and makes no claim about
 * other routes serving the same model IDs; a user who knows one binds adds a `modelModes` rule.
 *
 * The model ID OpenCode sends to the provider (`apiModelId`, Core's `apiModelID` on the request's
 * context event) decides when it is present, since it names the backing model even when the configured
 * model ID is an alias such as `opus-5-5`. A present API ID that names no covered model is not
 * overridden by a configured ID that looks like one. The configured ID is read only when no API ID is
 * known. An alias alone is not coverage.
 *
 * This is a recommendation for routes the documentation covers, not a test of what a route does: ICM
 * cannot see Core's compatibility override, the thinking setting or a custom endpoint, so a covered
 * model run with thinking off still counts, and an uncovered route that binds does not.
 */

export type ReasoningBindingFamily = "claude" | "gpt"

export interface ReasoningBindingRoute {
    readonly providerId?: string
    readonly modelId?: string
    readonly apiModelId?: string | null
}

/** Providers whose route sends acf-opencode's `drop_block` for Claude 5.1+ (Messages, Bedrock Converse). */
export const CLAUDE_BINDING_PROVIDERS: ReadonlySet<string> = new Set(["anthropic", "amazon-bedrock"])
/** OpenAI's own API, the route its documentation describes. */
export const GPT_BINDING_PROVIDERS: ReadonlySet<string> = new Set(["openai"])

type Version = { readonly major: number; readonly minor: number }

/** Core's `claudeVersion`, verbatim: gateway namespaces and Vertex `@`; a snapshot date is not a minor. */
const claudeVersion = (id: string): Version | undefined => {
    const match =
        /(?:^|[./])claude-(?<family>[a-z]+)-(?<major>\d+)(?:[.-](?<minor>\d{1,2}))?(?:$|[-:@])/.exec(
            id.toLowerCase(),
        )?.groups
    if (!match) return undefined
    return { major: Number(match.major), minor: Number(match.minor ?? 0) }
}

/**
 * `gpt-<major>[.<minor>]` at the start or after a namespace separator, ended like Core's Claude parse
 * (end, `-`, `:` or `@`), so `gpt-7b-local`, `gpt-6.2sol` and `gpt-6.20261125` do not parse; neither do
 * `gpt-oss` or the o-series.
 */
const gptVersion = (id: string): Version | undefined => {
    const match = /(?:^|[./])gpt-(\d+)(?:\.(\d{1,2}))?(?:$|[-:@])/.exec(id.toLowerCase())
    if (!match) return undefined
    return { major: Number(match[1]), minor: Number(match[2] ?? 0) }
}

const atLeast = (version: Version | undefined, major: number, minor: number): boolean =>
    version !== undefined &&
    (version.major > major || (version.major === major && version.minor >= minor))

/** The API ID's version when an API ID is known, else the configured ID's. */
const versionOf = (
    route: ReasoningBindingRoute,
    parse: (id: string) => Version | undefined,
): Version | undefined => {
    // A supplied API ID decides even when it does not parse; only an absent one falls back.
    const id = route.apiModelId ?? route.modelId
    return id ? parse(id) : undefined
}

/** The documented binding this serving route has, or undefined when none is established. */
export function reasoningBindingFamily(
    route: ReasoningBindingRoute | undefined,
): ReasoningBindingFamily | undefined {
    const provider = route?.providerId?.toLowerCase()
    if (!route || !provider) return undefined
    if (CLAUDE_BINDING_PROVIDERS.has(provider) && atLeast(versionOf(route, claudeVersion), 5, 1))
        return "claude"
    if (GPT_BINDING_PROVIDERS.has(provider) && atLeast(versionOf(route, gptVersion), 6, 2))
        return "gpt"
    return undefined
}

/**
 * CP-ctx-090 Revision 8 — the candidate build's model-visible texts, for the replay instrument.
 *
 * Everything here calls the shipping code: the system text is `renderIcmSystemPrompt` (the function v2's
 * request driver calls), the display is `presentAppliedCompress` (the planner's per-call decision, with
 * the block admitted and a character counter unless you supply one), the note is `appliedCompressNote`,
 * and the hints are the strings Core prints for a missing `content` / `content.summary`.
 *
 * CLI (run from the worktree root):
 *   node --import tsx scripts/cp090-candidate-render.ts system --mode optimize|cyclic|compact
 *       [--tools compress,extract-distill,prune] [--request-only refuse|allow] [--no-stored-history]
 *       [--no-instruction-refresh] [--display off] [--config overrides.json]
 *   node --import tsx scripts/cp090-candidate-render.ts display --input stored-input.json --block N
 *       [--output "Queued compress ..."]      prints {"input":{},"output":"<note>","basis":...} or null
 *   node --import tsx scripts/cp090-candidate-render.ts note --input stored-input.json --block N
 *       [--variant label|system-reminder]
 *   node --import tsx scripts/cp090-candidate-render.ts hints [--display off]
 *
 * Defaults match daily v2: every staging tool offered, `requestOnly: "refuse"` (the stored-notice
 * history), Core's instruction-refresh seam present, ICM's default configuration. `--config` deep-merges
 * a JSON object over that default (objects merge, arrays and scalars replace), for a session whose
 * configuration differs. A system render takes no other input: it is a pure function of these flags.
 */
import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { renderIcmSystemPrompt } from "../lib/hooks"
import { createSessionState } from "../lib/state/state"
import { appliedCompressNote, type AppliedNoteVariant } from "../lib/messages/applied-call-note"
import { presentAppliedCompress, type AppliedCompressDisplay } from "../lib/host/v2/applied-call-display"
import { missingContentHint, missingSummaryHint } from "../lib/tools/argument-hints"

export type CandidateMode = "optimize" | "cyclic" | "compact"
export type StagingTool = "compress" | "extract-distill" | "prune"

export interface CandidateSystemOptions {
    mode: CandidateMode
    /** The staging tools this request offers; `execute-management` is offered with any of them. */
    tools?: readonly StagingTool[]
    /** The request's notice delivery. Compact requires "refuse" in production. */
    requestOnly?: "refuse" | "allow"
    /** Whether the history already holds a stored notice (selects the stored-notice wording under "allow"). */
    storedHistory?: boolean
    /** Core's instruction-refresh seam (present on the daily build). */
    instructionRefresh?: boolean
    /** `tools.settings.appliedCallPlaceholders`; false removes the applied-call sentence. */
    display?: boolean
    /** A JSON object merged over ICM's default configuration. */
    config?: Record<string, unknown>
}

const isObject = (value: unknown): value is Record<string, any> =>
    value !== null && typeof value === "object" && !Array.isArray(value)

function merge(base: any, over: any): any {
    if (!isObject(base) || !isObject(over)) return over
    const out: Record<string, any> = { ...base }
    for (const [key, value] of Object.entries(over)) out[key] = key in base ? merge(base[key], value) : value
    return out
}

/** The candidate's system text (ICM's part of the system prompt) for one mode and tool set. */
export function candidateSystemText(options: CandidateSystemOptions): string {
    const tools = options.tools ?? ["compress", "extract-distill", "prune"]
    let config: any = deepCloneConfig(defaultConfig)
    if (options.config) config = merge(config, options.config)
    if (options.display !== undefined)
        config.tools.settings = { ...config.tools.settings, appliedCallPlaceholders: options.display }
    const state: any = createSessionState()
    state.agentName = "replay"
    state.modelId = "replay"
    state.resolvedMode = options.mode
    state.requestContext = {
        requestOnly: options.requestOnly ?? "refuse",
        managementTools: tools.length ? [...tools, "execute-management"] : [],
    }
    state.historyHoldsNotice = options.storedHistory ?? true
    const text = renderIcmSystemPrompt(state, config, { instructionRefresh: options.instructionRefresh ?? true })
    if (text === undefined) throw new Error("no staging tool offered: ICM renders no system text")
    return text
}

/** The T display of one applied compress call whose summary became block `block`, or undefined when the
 * call keeps its stored form (it does not shrink, or a part cannot be encoded). Uses the shipping decision;
 * the counter defaults to characters, which is the decision ICM falls back to when counting fails. */
export function candidateDisplay(
    storedInput: unknown,
    block: number,
    storedOutput = "Queued compress for message range.",
    counter: { count(text: string): number; countBatch?(texts: string[]): number } = { count: (text) => text.length },
): AppliedCompressDisplay | undefined {
    const part: any = {
        type: "tool", tool: "compress", callID: "call_replay", id: "prt_replay", messageID: "msg_replay", sessionID: "ses_replay",
        state: { status: "completed", input: storedInput, output: storedOutput, title: "", metadata: {}, time: { start: 0, end: 0 } },
    }
    const entry: any = { compressBlockId: block, distillRevisionCount: 0, distillProducts: [] }
    const counting: any = { kind: "replay", count: counter.count, countBatch: counter.countBatch ?? ((texts: string[]) => texts.reduce((n, t) => n + counter.count(t), 0)) }
    return presentAppliedCompress(part, entry, counting, new Set(), new Set([block]))
}

/** The note alone, in either variant ("label" is production). */
export const candidateNote = (storedInput: unknown, block: number, variant: AppliedNoteVariant = "label") =>
    appliedCompressNote(storedInput, block, variant)

/** The two refusal hints as Core prints them (`- <path>: <message>`). */
export const candidateHints = (display = true) => ({
    content: `- content: ${missingContentHint(display)}`,
    summary: `- content.summary: ${missingSummaryHint(display)}`,
})

function flag(args: string[], name: string): string | undefined {
    const at = args.indexOf(name)
    return at >= 0 ? args[at + 1] : undefined
}

function main(args: string[]): void {
    const [command, ...rest] = args
    const readJson = (path: string | undefined) => {
        if (!path) throw new Error("--input <file> is required")
        return JSON.parse(readFileSync(path, "utf8"))
    }
    if (command === "system") {
        const mode = flag(rest, "--mode") as CandidateMode
        if (!["optimize", "cyclic", "compact"].includes(mode)) throw new Error("--mode optimize|cyclic|compact")
        const tools = flag(rest, "--tools")?.split(",").map((t) => t.trim()).filter(Boolean) as StagingTool[] | undefined
        const configPath = flag(rest, "--config")
        process.stdout.write(candidateSystemText({
            mode,
            tools,
            requestOnly: (flag(rest, "--request-only") as "refuse" | "allow" | undefined) ?? "refuse",
            storedHistory: !rest.includes("--no-stored-history"),
            instructionRefresh: !rest.includes("--no-instruction-refresh"),
            display: flag(rest, "--display") === "off" ? false : undefined,
            config: configPath ? readJson(configPath) : undefined,
        }))
    } else if (command === "display") {
        const shown = candidateDisplay(readJson(flag(rest, "--input")), Number(flag(rest, "--block")), flag(rest, "--output"))
        process.stdout.write(JSON.stringify(shown ?? null) + "\n")
    } else if (command === "note") {
        const variant = (flag(rest, "--variant") as AppliedNoteVariant | undefined) ?? "label"
        process.stdout.write((candidateNote(readJson(flag(rest, "--input")), Number(flag(rest, "--block")), variant) ?? "null") + "\n")
    } else if (command === "hints") {
        const hints = candidateHints(flag(rest, "--display") !== "off")
        process.stdout.write(`${hints.content}\n${hints.summary}\n`)
    } else {
        throw new Error("usage: system | display | note | hints (see the header of scripts/cp090-candidate-render.ts)")
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2))

// Author: Partner-Opus 2026-11-30T12:05-06:00
// CP-ctx-101 A1-R / A1-G. The pinned host's (V2_PIN, b418ce8acc at CP-ctx-101) REAL converter (to-llm-message.ts) and OpenAI Responses lowering
// (open-responses.ts lowerMessages) answer two questions per stored row, independently of ICM's mirrors:
//   - does Core send anything from this row at all (A1-R: refused rows send nothing)?
//   - does the GPT body carry an encrypted reasoning item from this row (A1-G)?
// Same isolation as icm3-a1-host.ts: an owned scratch install, git show only, no network or process work.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { hostBun } from "../local-checkouts"
import { CONVERTER, converterSetup } from "./icm3-a1-host"

export type ReplayJob = {
    name: string
    rows: any[]
    model: { providerID: string; id: string }
    /** Lower each converted message through the OpenAI Responses protocol. */
    lower?: boolean
}

export type ReplayAnswer = {
    /** Row ID of every message Core converted, in order (a row can yield several). */
    sources: string[]
    /** Per converted message, its text content joined (CP-ctx-101 review S3: what a row's own messages say). */
    texts: string[]
    /** Per job row ID, whether Core's real label plan (acf/context/labels.ts `plan`) gives the row a label
     * (CP-ctx-101 review R3-B2: ICM's no-label mirror is tied to this rule). */
    labelled: Record<string, boolean>
    /** Per converted message: its source row and the encrypted payloads of its reasoning parts. */
    reasoning: { source: string; encrypted: (string | null)[] }[]
    /** Per converted message, when lowered: the encrypted_content of each Responses reasoning item. */
    lowered?: { source: string; encrypted: (string | null)[] }[]
}

export function replayWithV2(jobs: ReplayJob[], prepared = converterSetup()): ReplayAnswer[] {
    const { env, source } = prepared
    const entry = pathToFileURL(join(source, "packages/core/src/session/runner/to-llm-message.ts")).href
    const responses = pathToFileURL(join(source, "packages/ai/src/protocols/open-responses.ts")).href
    const labels = pathToFileURL(join(source, "packages/core/src/acf/context/labels.ts")).href
    const program = `
        const blocked = () => { throw new Error("A1 replay probe attempted network/process work") }
        globalThis.fetch = blocked
        Bun.spawn = blocked
        Bun.spawnSync = blocked
        const { toLLMMessagesWithSources } = await import(${JSON.stringify(entry)})
        const { lowerMessages } = await import(${JSON.stringify(responses)})
        const { plan } = await import(${JSON.stringify(labels)})
        const template = { emit: true, separator: " ", open: "<icm-id>", prefix: "msg", blockPrefix: "b", minDigits: 4, close: "</icm-id>" }
        const { Effect } = await import("effect")
        const jobs = JSON.parse(await Bun.stdin.text())
        const outputs = jobs.map((job) => {
            const result = toLLMMessagesWithSources(job.rows, job.model)
            if (result.messages.length !== result.sources.length) throw new Error(job.name + ": converter source mismatch")
            const key = job.model.providerID
            const reasoning = result.messages.map((message, index) => ({
                source: result.sources[index],
                encrypted: message.content.filter((part) => part.type === "reasoning").map((part) => {
                    const value = part.providerMetadata?.[key]?.reasoningEncryptedContent
                    return typeof value === "string" ? value : null
                }),
            }))
            const lowered = job.lower ? result.messages.map((message, index) => {
                const request = {
                    model: { id: job.model.id, provider: job.model.providerID, route: { providerMetadataKey: key }, capabilities: {} },
                    messages: [message],
                    tools: [],
                }
                const items = Effect.runSync(lowerMessages(request, { name: key }))
                return {
                    source: result.sources[index],
                    encrypted: items.filter((item) => item.type === "reasoning")
                        .map((item) => typeof item.encrypted_content === "string" ? item.encrypted_content : null),
                }
            }) : undefined
            const texts = result.messages.map((message) => typeof message.content === "string" ? message.content
                : message.content.filter((part) => part.type === "text").map((part) => part.text).join(""))
            const labelled = Object.fromEntries(job.rows.map((row, index) => [row.id,
                plan([{ seq: index + 1, message: row }], new Map([[row.id, index + 1]]), template).length > 0]))
            return { sources: result.sources, texts, labelled, reasoning, ...(lowered ? { lowered } : {}) }
        })
        console.log(JSON.stringify(outputs))
    `
    const result = JSON.parse(
        execFileSync(hostBun(), ["--no-env-file", "--no-install", "--eval", program], {
            cwd: CONVERTER,
            env,
            input: JSON.stringify(jobs),
            encoding: "utf8",
            stdio: ["pipe", "pipe", "pipe"],
            maxBuffer: 32 * 1024 * 1024,
            timeout: 120000,
        }),
    )
    assert.equal(result.length, jobs.length)
    return result
}

/**
 * CP-ctx-101 C4/C4b. The pinned host's REAL text-request normalizer (`@opencode/ai` `llm.ts` `request`) builds a
 * request from `input` (a `prompt` is added), and ICM's own `encodeSnapshot` projects that object in the same
 * process, so the allowlist is checked against the merged request's actual shape, not a restatement.
 */
export function snapshotOfV2Request(
    input: Record<string, unknown>,
    prepared = converterSetup(),
): { keys: string[]; record: Record<string, unknown>; bytes: string; transport: string } {
    const { env, source } = prepared
    const llm = pathToFileURL(join(source, "packages/ai/src/llm.ts")).href
    const snapshot = pathToFileURL(fileURLToPath(new URL("../../lib/host/v2/snapshot-record.ts", import.meta.url))).href
    const program = `
        const blocked = () => { throw new Error("A1 request probe attempted network/process work") }
        globalThis.fetch = blocked
        Bun.spawn = blocked
        Bun.spawnSync = blocked
        const { request } = await import(${JSON.stringify(llm)})
        const { encodeSnapshot } = await import(${JSON.stringify(snapshot)})
        const input = JSON.parse(await Bun.stdin.text())
        const built = request({ ...input, prompt: "hi" })
        const bytes = encodeSnapshot({ header: {}, facts: null, sources: undefined }, built)
        // The transport values as Core's object holds them, before ICM's projection (the test's premise for its plants).
        const transport = JSON.stringify({ headers: built.headers, http: built.http, id: built.id, timeout: built.timeout })
        console.log(JSON.stringify({ keys: Object.keys(built).filter((key) => built[key] !== undefined), bytes, transport }))
    `
    const result = JSON.parse(
        execFileSync(hostBun(), ["--no-env-file", "--no-install", "--eval", program], {
            cwd: CONVERTER,
            env,
            input: JSON.stringify(input),
            encoding: "utf8",
            stdio: ["pipe", "pipe", "pipe"],
            maxBuffer: 8 * 1024 * 1024,
            timeout: 120000,
        }),
    )
    return { keys: result.keys, bytes: result.bytes, transport: result.transport, record: JSON.parse(result.bytes).request }
}

/** A shell result as Core's `shell/result.ts` takes it (`Result`): the record and the captured output. */
export type ShellResultInput = {
    info: { id: string; command: string; status: string; exit?: number; signal?: string; file?: string }
    capture?: { output: string; truncated: boolean; killed?: string }
}

/**
 * CP-ctx-101 C9. The pinned host's REAL `ShellResult.userNotification` (`shell/result.ts`): the exact text
 * and metadata Core stores for a user `!` result, so ICM's wrapper parse is checked against Core's producer
 * rather than a restated string.
 */
export function userShellNotificationsWithV2(
    inputs: ShellResultInput[],
    prepared = converterSetup(),
): { text: string; metadata: Record<string, unknown> }[] {
    const { env, source } = prepared
    const entry = pathToFileURL(join(source, "packages/core/src/shell/result.ts")).href
    const program = `
        const blocked = () => { throw new Error("A1 shell probe attempted network/process work") }
        globalThis.fetch = blocked
        Bun.spawn = blocked
        Bun.spawnSync = blocked
        const { userNotification } = await import(${JSON.stringify(entry)})
        const inputs = JSON.parse(await Bun.stdin.text())
        console.log(JSON.stringify(inputs.map((input) => userNotification(input))))
    `
    const result = JSON.parse(
        execFileSync(hostBun(), ["--no-env-file", "--no-install", "--eval", program], {
            cwd: CONVERTER,
            env,
            input: JSON.stringify(inputs),
            encoding: "utf8",
            stdio: ["pipe", "pipe", "pipe"],
            maxBuffer: 8 * 1024 * 1024,
            timeout: 120000,
        }),
    )
    assert.equal(result.length, inputs.length)
    return result
}

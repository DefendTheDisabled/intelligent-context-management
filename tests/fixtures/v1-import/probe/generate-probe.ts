// Author: Assistant-Sonnet 2026-11-08T18:59-06:00
// Edited by: Assistant-Sonnet 2026-11-08T23:32-06:00 - the builders are exported for the M3e pin probes; output unchanged
// Hand-made v1 rows (the FX1 fixture row form) used to prove the FX2 importer instrument. Synthetic: every ID,
// time and text is invented; none of it is session data. Each scenario is one small v1 session exercising one
// importer behaviour. `data` is the message/part JSON without its id/sessionID/messageID, which live in columns
// (v1's SQLite storage shape, read back by the importer as { ...data, id, sessionID }).
//
//   node --import tsx --import ./tests/xdg-isolate.mjs tests/fixtures/v1-import/probe/generate-probe.ts [--check]
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
export const PROBE_V1 = join(HERE, "v1")

// The builders below are exported so a test can assemble one-off v1 sessions in memory (the M3e pin probes);
// nothing exported here changes what the generator writes.
export type Json = Record<string, unknown>
export type Ids = (label: string) => string
export type Spec = {
    label: string
    at: number
    updated?: number
    info: (id: Ids) => Json
    parts?: Json[] | ((id: Ids) => Json[])
}

const MODEL = { providerID: "anthropic", modelID: "claude-probe" }
const TOKENS = { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } }

export const user = (
    label: string,
    at: number,
    parts: Json[] | ((id: Ids) => Json[]),
    agent = "build",
): Spec => ({
    label,
    at,
    info: () => ({ role: "user", time: { created: at }, agent, model: MODEL }),
    parts,
})
export const assistant = (
    label: string,
    at: number,
    done: number,
    parent: string,
    parts: Json[] | ((id: Ids) => Json[]),
    extra: Json = {},
    agent = "build",
): Spec => ({
    label,
    at,
    updated: done,
    info: (id) => ({
        role: "assistant",
        time: { created: at, completed: done },
        parentID: id(parent),
        modelID: MODEL.modelID,
        providerID: MODEL.providerID,
        mode: agent,
        agent,
        path: { cwd: "/probe", root: "/probe" },
        cost: 0.01,
        tokens: TOKENS,
        finish: "stop",
        ...extra,
    }),
    parts,
})

export const text = (value: string, extra: Json = {}): Json => ({
    type: "text",
    text: value,
    ...extra,
})
const completed = (input: Json, output: string, start: number, end: number): Json => ({
    status: "completed",
    input,
    output,
    title: "probe",
    metadata: {},
    time: { start, end },
})
const tool = (callID: string, name: string, state: Json): Json => ({
    type: "tool",
    callID,
    tool: name,
    state,
})

export type Built = { name: string; text: string }

export function scenario(
    slug: string,
    session: { parentID?: string | null; agent?: string | null; title: string },
    specs: Spec[],
    notes: string,
): Built {
    const sessionID = `ses_probe_${slug.replaceAll("-", "")}`
    const compact = slug.replaceAll("-", "")
    const ids = new Map(specs.map((spec) => [spec.label, `msg_probe_${compact}_${spec.label}`]))
    const id: Ids = (label) => {
        const value = ids.get(label)
        assert.ok(value, `${slug}: unknown message label ${label}`)
        return value
    }
    const message = specs.map((spec) => ({
        id: id(spec.label),
        session_id: sessionID,
        time_created: spec.at,
        time_updated: spec.updated ?? spec.at,
        data: JSON.stringify(spec.info(id)),
    }))
    const part = specs.flatMap((spec) => {
        const list = typeof spec.parts === "function" ? spec.parts(id) : (spec.parts ?? [])
        return list.map((data, index) => ({
            id: `prt_probe_${compact}_${spec.label}_${String(index).padStart(2, "0")}`,
            message_id: id(spec.label),
            session_id: sessionID,
            time_created: spec.at,
            time_updated: spec.at,
            data: JSON.stringify(data),
        }))
    })
    const fixture = {
        format: "icm.v1-import-fixture/1",
        scenario: `probe-${slug}`,
        pin: null,
        persistedVersion: null,
        generator: "tests/fixtures/v1-import/probe/generate-probe.ts",
        session: {
            id: sessionID,
            parentID: session.parentID ?? null,
            agent: session.agent ?? null,
            title: session.title,
        },
        rows: { message, part },
        sidecar: null,
        oracle: { notes },
    }
    return { name: `probe-${slug}.json`, text: JSON.stringify(fixture, null, 2) + "\n" }
}

export function buildAll(): Built[] {
    return [
        scenario(
            "plain",
            { agent: "build", title: "probe: plain user/assistant/tool session" },
            [
                user("u1", 1000, [text("Find where the config is loaded.")]),
                assistant("a1", 2000, 3000, "u1", [
                    { type: "step-start" },
                    {
                        type: "reasoning",
                        text: "Look for the loader.",
                        time: { start: 2010, end: 2050 },
                    },
                    text("Searching the repository."),
                    tool(
                        "call_probe_plain_1",
                        "grep",
                        completed({ pattern: "config" }, "src/a.ts:1: config", 2100, 2200),
                    ),
                    {
                        type: "step-finish",
                        reason: "tool-calls",
                        cost: 0.001,
                        tokens: { input: 5, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
                    },
                ]),
                user("u2", 4000, [text("Thanks, that is enough.")]),
                assistant("a2", 5000, 6000, "u2", [text("Done.")]),
            ],
            "IDs and call IDs survive; no renamed tool, so no trailing system notice row.",
        ),
        scenario(
            "tool-states",
            { agent: "build", title: "probe: tool states" },
            [
                user("u1", 1000, [text("Run the checks.")]),
                assistant("a1", 2000, 3000, "u1", [
                    tool(
                        "call_probe_tools_done",
                        "grep",
                        completed({ pattern: "x" }, "hit", 2100, 2200),
                    ),
                    tool("call_probe_tools_error", "glob", {
                        status: "error",
                        input: { pattern: "*.nope" },
                        error: "no such directory",
                        metadata: {},
                        time: { start: 2300, end: 2400 },
                    }),
                    tool("call_probe_tools_interrupted", "list", {
                        status: "error",
                        input: { path: "." },
                        error: "stopped",
                        metadata: { interrupted: true },
                        time: { start: 2450, end: 2460 },
                    }),
                    tool("call_probe_tools_running", "grep", {
                        status: "running",
                        input: { pattern: "y" },
                        time: { start: 2500 },
                    }),
                    tool("call_probe_tools_pending", "grep", {
                        status: "pending",
                        input: {},
                        raw: "",
                    }),
                ]),
            ],
            "completed, errored, interrupted-errored, running and pending v1 tool states: the first stays completed, the rest become terminal error items.",
        ),
        scenario(
            "user-shapes",
            { agent: "build", title: "probe: user message shapes" },
            [
                user("u1", 1000, [
                    text("Run the tests."),
                    text("Environment: CI mode.", { synthetic: true }),
                ]),
                assistant("a1", 2000, 2500, "u1", [text("Running.")]),
                user("u2", 3000, [
                    text("<system-reminder>Mind the budget.</system-reminder>", {
                        synthetic: true,
                    }),
                ]),
                assistant("a2", 4000, 4500, "u2", [text("Understood.")]),
                user("u3", 5000, [text("hidden note", { ignored: true })]),
                assistant("a3", 6000, 6500, "u3", [text("Continuing.")]),
            ],
            "u1 mixes ordinary and synthetic text (user row + <id>_1 synthetic companion); u2 is synthetic-only; u3 is ignored-only (empty synthetic row).",
        ),
        scenario(
            "user-file",
            { agent: "build", title: "probe: user file attachment" },
            [
                user("u1", 1000, [
                    text("Summarize the attachment."),
                    {
                        type: "file",
                        mime: "text/plain",
                        filename: "note.txt",
                        url: "data:text/plain;base64,aGVsbG8=",
                        source: {
                            type: "file",
                            path: "note.txt",
                            text: { value: "@note.txt", start: 0, end: 9 },
                        },
                    },
                ]),
                assistant("a1", 2000, 2500, "u1", [text("It says hello.")]),
            ],
            "An inline data: file part becomes a user file attachment with its mention.",
        ),
        scenario(
            "compaction-pair",
            { agent: "build", title: "probe: completed compaction pair" },
            [
                user("u1", 1000, [text("First request.")]),
                assistant("a1", 2000, 2500, "u1", [text("First reply.")]),
                user("u2", 3000, [text("Second request.")]),
                assistant("a2", 4000, 4500, "u2", [text("Second reply.")]),
                user("c1", 5000, (id) => [
                    { type: "compaction", auto: false, tail_start_id: id("u2") },
                ]),
                assistant("s1", 6000, 7000, "c1", [text("Earlier: two requests and replies.")], {
                    summary: true,
                }),
                user("u3", 8000, [text("Third request.")]),
                assistant("a3", 9000, 9500, "u3", [text("Third reply.")]),
            ],
            "The compaction user message and its summary assistant (summary:true, parentID = the user message) become ONE compaction row under the user message's ID; tail_start_id yields metadata.recent.",
        ),
        scenario(
            "compaction-incomplete",
            { agent: "build", title: "probe: unpaired and failed compactions" },
            [
                user("u1", 1000, [text("One.")]),
                assistant("a1", 2000, 2500, "u1", [text("Reply.")]),
                user("c1", 3000, [{ type: "compaction", auto: true }]),
                user("u2", 4000, [text("Two.")]),
                assistant("a2", 5000, 5500, "u2", [text("Reply two.")]),
                user("c2", 6000, [{ type: "compaction", auto: false }]),
                assistant("s2", 7000, 7500, "c2", [], {
                    summary: true,
                    error: { name: "UnknownError", data: { message: "boom" } },
                }),
                user("u3", 8000, [text("Three.")]),
            ],
            "Negative control for the pair: a compaction message with no summary, and one whose summary failed, project to no compaction row.",
        ),
        scenario(
            "renamed-tools",
            { agent: "build", title: "probe: renamed tools notice" },
            [
                user("u1", 1000, [text("Read the file and run it.")]),
                assistant("a1", 2000, 3000, "u1", [
                    tool(
                        "call_probe_renamed_1",
                        "read",
                        completed({ filePath: "/probe/a.txt" }, "contents", 2100, 2200),
                    ),
                    tool(
                        "call_probe_renamed_2",
                        "bash",
                        completed({ command: "echo hi" }, "hi", 2300, 2400),
                    ),
                ]),
            ],
            "Calls to renamed v1 tools leave the names intact and append a trailing system notice row <lastID>_1.",
        ),
        scenario(
            "child",
            {
                parentID: "ses_probe_parent",
                agent: null,
                title: "probe: child session without a stored agent",
            },
            [
                user("u1", 1000, [text("Locate the parser.")], "explore"),
                assistant(
                    "a1",
                    2000,
                    2500,
                    "u1",
                    [text("Found it in src/parser.ts.")],
                    {},
                    "explore",
                ),
            ],
            "The session row carries no agent: the importer takes the latest user message's agent (explore).",
        ),
        scenario(
            "assistant-errors",
            { agent: "build", title: "probe: assistant errors" },
            [
                user("u1", 1000, [text("Try something.")]),
                assistant("a1", 2000, 2500, "u1", [text("Starting")], {
                    finish: "unknown",
                    error: {
                        name: "MessageAbortedError",
                        data: { message: "The operation was aborted." },
                    },
                }),
                user("u2", 3000, [text("Again.")]),
                assistant("a2", 4000, 4500, "u2", [], {
                    finish: "error",
                    error: {
                        name: "APIError",
                        data: { message: "Overloaded", statusCode: 529, isRetryable: true },
                    },
                }),
            ],
            "An aborted and a provider-errored assistant row must survive Core's own read decode.",
        ),
    ]
}

function main(argv: string[]) {
    const check = argv.includes("--check")
    mkdirSync(PROBE_V1, { recursive: true })
    const problems: string[] = []
    for (const { name, text: body } of buildAll()) {
        const path = join(PROBE_V1, name)
        if (check) {
            if (!existsSync(path) || readFileSync(path, "utf8") !== body)
                problems.push(`${path}: differs from its generator`)
        } else writeFileSync(path, body)
    }
    if (check) {
        for (const problem of problems) console.error(problem)
        console.log(`${buildAll().length} probe fixture(s) checked, ${problems.length} problem(s)`)
        if (problems.length) process.exitCode = 1
    } else console.log(`${buildAll().length} probe fixture(s) written to ${PROBE_V1}`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
    main(process.argv.slice(2))

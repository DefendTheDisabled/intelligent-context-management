// Author: Partner-GPT 2026-10-31T16:30-05:00
// Edited by: Partner-GPT 2026-10-31T23:16-05:00 — Preliminary-A1 fixes; freeze raw owner retirement as pending, not a v1 oracle; disclose worktree-ICM expected-path dependencies for the §9 audit.
// CP-ctx-074 S-71. One instrument, C0's own format; never launches a host/provider.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { registerHooks } from "node:module"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { Schema } from "effect"
import { SessionMessage } from "@opencode/schema/session-message"
import { createFake } from "../../.c0/packages/core/test/acf/context/fake"
import {
    SESSION,
    facts,
    decodeRow,
    summarize,
    runContracts,
    fixtureRows,
    type Harness,
    type ContractAdapter,
} from "../../.c0/packages/core/test/acf/context/suite"
import fixtures from "../../.c0/packages/core/test/acf/context/fixtures.json" with { type: "json" }
import audit from "../../.c0/packages/core/test/acf/context/audit-fixtures.json" with { type: "json" }
import consumer from "../../.c0/packages/core/test/acf/context/consumer-fixtures.json" with { type: "json" }
import reaudit from "../../.c0/packages/core/test/acf/context/reaudit-fixtures.json" with { type: "json" }
import { select } from "../../.c0/packages/core/test/acf/context/population"
import type {
    StoredRow as Row,
    ContextRecord,
    Boundary,
} from "../../.c0/packages/plugin/src/promise/acf-context"
import { FOUNDATION_OWNER } from "../../lib/host/v2/capability"
import { defaultConfig } from "../../lib/config"
import { createIcmV2SessionState } from "../../lib/host/v2/session-state"
import { createSessionState } from "../../lib/state/state"
import { readPolicyView, type RecordsSession } from "../../lib/host/v2/policy-view"
import { mapRows } from "../../lib/host/v2/evidence"
import { commitFinishedGraph, type FinishedGraph } from "../../lib/host/v2/records/compile"
import { authoredAt } from "../../lib/host/v2/records/read"
import {
    computeCandidateRecordIntegrity,
    computeStoredSummaryFingerprint,
    computeOrderedPartIdsFingerprint,
    computeOriginMigrationFingerprint,
} from "../../lib/state/fingerprints"
import { recomputeRecordIntegrity } from "../../lib/state/migration"
import type { CoreCommit, CoreAuthor, RecordCore } from "../../lib/host/v2/records/types"
import type { OutputAuthorityCandidateGraph } from "../../lib/state/output-authority-candidate-graph"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const OUTPUT = join(ROOT, "tests/fixtures/icm3-a1.json")
const ORACLE = "C:/Users/Sean/AppData/Local/Temp/opencode/icm3-a1-oracle"
const V1 = "92e6c4f4528ee08ebfd58f9c5d9dd90db4ef6d8e"
const BASE = "a0dc1ecbcc081da1dac81465e8636fea4e124c86"
const C0 = "db902cbb716001a9fe8cc6ba1e9cf4c6c5d1b025"
const SOURCE = "C:/ai-work/DTD/context-management/intelligent-context-management"
const HOST = "C:/ai-work/DTD/opencode-pr/opencode_main"
const CONVERTER = "C:/Users/Sean/AppData/Local/Temp/opencode/icm3-a1-converter"
const V2 = "56e72bb8c8"
const BUN = "C:/ai-work/testing/runtime/bun-1.4.2/bun.exe"
const sha = (value: Buffer | string) => createHash("sha256").update(value).digest("hex")
const json = <T>(value: T): T => JSON.parse(JSON.stringify(value))
const logger: any = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    forSession() {
        return logger
    },
}
const template = fixtures.template
const config = () => {
    const cfg = structuredClone(defaultConfig)
    cfg.contextAwareness.stepProtection = 0
    cfg.tools.settings.appliedCallPlaceholders = false
    return cfg
}
type Step = Record<string, any> & { op: string }
type Case = {
    name: string
    slice: string
    rows: string[]
    steps: Step[]
    note?: string
    enroll?: boolean
}
type Export = {
    source: { commit: string; note: string }
    template: typeof template
    rows: any[]
    cases: Case[]
}
type Conversion = {
    name: string
    step: Step
    rows: any[]
    labels: any[]
    model: { providerID: string; id: string }
    kept: Record<string, any[]>
}
type Fake = ReturnType<typeof createFake>
type Oracle = Record<string, any>
type Author = CoreAuthor | { kind: "import"; anchor: Row["message"]["id"] }
let oracleRun = 0

/** An independent scratch install; none of the archived host source is patched. */
function converterSetup() {
    const owner = JSON.parse(readFileSync(join(CONVERTER, "owner.json"), "utf8"))
    assert.equal(owner.commit, V2)
    assert.equal(owner.owner, "Partner-GPT@context-management:ses_e6c24ddf3ffeiaSl8y02b25GdT")
    const env: NodeJS.ProcessEnv = {
        SystemRoot: process.env.SystemRoot,
        ComSpec: process.env.ComSpec,
        PATH: `${dirname(BUN)};${process.env.SystemRoot}/System32`,
        HOME: join(CONVERTER, "runtime/home"),
        USERPROFILE: join(CONVERTER, "runtime/home"),
        APPDATA: join(CONVERTER, "runtime/appdata"),
        LOCALAPPDATA: join(CONVERTER, "runtime/localappdata"),
        TEMP: join(CONVERTER, "runtime/tmp"),
        TMP: join(CONVERTER, "runtime/tmp"),
        TMPDIR: join(CONVERTER, "runtime/tmp"),
        OPENCODE_TEST_HOME: join(CONVERTER, "runtime/home"),
        XDG_CONFIG_HOME: join(CONVERTER, "runtime/config"),
        XDG_CACHE_HOME: join(CONVERTER, "runtime/cache"),
        XDG_STATE_HOME: join(CONVERTER, "runtime/state"),
        XDG_DATA_HOME: join(CONVERTER, "runtime/data"),
        BUN_INSTALL_CACHE_DIR: join(CONVERTER, "install-cache"),
        NODE_ENV: "test",
        CI: "true",
    }
    for (const key of [
        "HOME",
        "APPDATA",
        "LOCALAPPDATA",
        "TEMP",
        "XDG_CONFIG_HOME",
        "XDG_CACHE_HOME",
        "XDG_STATE_HOME",
        "XDG_DATA_HOME",
    ])
        mkdirSync(env[key]!, { recursive: true })
    assert.equal(execFileSync(BUN, ["--version"], { env, encoding: "utf8" }).trim(), "1.4.2")
    const packages = ["core", "ai", "schema", "util"]
    const paths = [
        "package.json",
        "bun.lock",
        "patches",
        ...packages.flatMap((name) => [`packages/${name}/package.json`, `packages/${name}/src`]),
    ]
    const archive = execFileSync(
        "git",
        ["-C", HOST, "-c", "core.autocrlf=false", "archive", V2, "--", ...paths],
        { maxBuffer: 128 * 1024 * 1024 },
    )
    const names = execFileSync("tar", ["-tf", "-"], {
        input: archive,
        encoding: "utf8",
        maxBuffer: 8 * 1024 * 1024,
    })
        .trim()
        .split(/\r?\n/)
        .filter((name) => !name.endsWith("/"))
    for (const name of names)
        assert.ok(
            !name.split("/").some((part) => !part || part === ".." || part.startsWith(".env")),
            `unsafe archive path: ${name}`,
        )
    const source = join(CONVERTER, "source")
    const marker = join(CONVERTER, "archive-sha256.json")
    if (!existsSync(marker)) {
        assert.equal(existsSync(source), false, "refuse pre-existing unverified converter source")
        mkdirSync(source)
        execFileSync("tar", ["-xf", "-", "-C", source], { input: archive })
        writeFileSync(marker, JSON.stringify({ commit: V2, archive: sha(archive) }) + "\n")
    }
    assert.equal(JSON.parse(readFileSync(marker, "utf8")).archive, sha(archive))
    for (const name of names)
        assert.equal(
            sha(readFileSync(join(source, name))),
            sha(
                execFileSync("git", ["-C", HOST, "show", `${V2}:${name}`], {
                    maxBuffer: 64 * 1024 * 1024,
                }),
            ),
            `converter source changed: ${name}`,
        )
    const root = JSON.parse(readFileSync(join(source, "package.json"), "utf8"))
    const dependencies: Record<string, string> = {}
    for (const name of packages) {
        const manifest = JSON.parse(
            readFileSync(join(source, `packages/${name}/package.json`), "utf8"),
        )
        for (const [pkg, version] of Object.entries(manifest.dependencies ?? {}) as [
            string,
            string,
        ][]) {
            if (version.startsWith("workspace:")) continue
            const resolved = version === "catalog:" ? root.workspaces.catalog[pkg] : version
            assert.equal(typeof resolved, "string", `unresolved converter dependency: ${pkg}`)
            if (dependencies[pkg]) assert.equal(dependencies[pkg], resolved)
            dependencies[pkg] = resolved
        }
    }
    const resolveCatalog = (value: string, name: string) =>
        value === "catalog:" ? root.workspaces.catalog[name] : value
    const manifest = {
        name: "icm3-a1-isolated-converter",
        private: true,
        type: "module",
        dependencies,
        overrides: Object.fromEntries(
            Object.entries(root.overrides ?? {}).map(([name, value]) => [
                name,
                resolveCatalog(value as string, name),
            ]),
        ),
        patchedDependencies: Object.fromEntries(
            Object.entries(root.patchedDependencies ?? {}).map(([name, value]) => [
                name,
                `source/${value}`,
            ]),
        ),
    }
    const manifestBytes = JSON.stringify(manifest, null, 2) + "\n"
    const manifestPath = join(CONVERTER, "package.json")
    if (existsSync(manifestPath)) assert.equal(readFileSync(manifestPath, "utf8"), manifestBytes)
    else writeFileSync(manifestPath, manifestBytes)
    const aliases = Object.fromEntries(
        packages.flatMap((name) => [
            [`@opencode/${name}/*`, [`./source/packages/${name}/src/*`]],
            ...(["ai", "schema"].includes(name)
                ? [[`@opencode/${name}`, [`./source/packages/${name}/src/index.ts`]]]
                : []),
        ]),
    )
    const aliasPath = join(CONVERTER, "tsconfig.json")
    const aliasBytes = JSON.stringify({ compilerOptions: { paths: aliases } }) + "\n"
    if (existsSync(aliasPath)) assert.equal(readFileSync(aliasPath, "utf8"), aliasBytes)
    else writeFileSync(aliasPath, aliasBytes)
    if (!existsSync(join(CONVERTER, "node_modules")))
        execFileSync(BUN, ["install", "--ignore-scripts", "--backend=copyfile", "--no-env-file"], {
            cwd: CONVERTER,
            env,
            stdio: "inherit",
            timeout: 10 * 60 * 1000,
        })
    return { env, source }
}

/** Batch the pure converter; only the C0 projection, never host/service startup, leaves this child. */
function convertWithV2(jobs: Omit<Conversion, "step">[], prepared = converterSetup()): any[][] {
    const { env, source } = prepared
    const entry = pathToFileURL(
        join(source, "packages/core/src/session/runner/to-llm-message.ts"),
    ).href
    const recent = pathToFileURL(join(source, "packages/core/src/session/recent-text.ts")).href
    const program = `
        const blocked = () => { throw new Error("A1 pure converter attempted network/process work") }
        globalThis.fetch = blocked
        Bun.spawn = blocked
        Bun.spawnSync = blocked
        const { toLLMMessagesWithSources } = await import(${JSON.stringify(entry)})
        const { messageToText } = await import(${JSON.stringify(recent)})
        const jobs = JSON.parse(await Bun.stdin.text())
        const outputs = jobs.map((job) => {
            // Native history rebuilds recent text before conversion. Use its real
            // formatter over the separately v1-rendered kept population, not raw rows.
            // That population's state still depends on ICM's reader; see report §9.
            for (const row of job.rows) if (job.kept[row.id]) row.metadata = {
                ...row.metadata,
                recent: job.kept[row.id].map(messageToText).filter(Boolean).join("\\n\\n"),
            }
            const trailing = new Map(job.labels.filter((p) => p.kind === "trailing").map((p) => [p.messageID, p]))
            const tools = new Map(job.labels.filter((p) => p.kind === "tool").map((p) => [p.messageID + "\\0" + p.callID, p]))
            const placements = new Map(job.labels.map((label) => [label, 0]))
            const placed = (label) => placements.set(label, placements.get(label) + 1)
            const prelabelled = new Set()
            for (const row of job.rows) if (row.type === "assistant" && trailing.has(row.id)) {
                // These forms are absent from this export. Refuse a future unqualified
                // mapping instead of silently inventing error/refusal or recovery policy.
                if (row.error !== undefined || row.finish === "content-filter" || row.snapshotNotice?.resumed ||
                    (row.content.length > 0 && row.content.every((p) => ["text", "reasoning"].includes(p.type) && p.text === "")))
                    throw new Error(job.name + ": A1 unsupported trailing-label form: " + row.id)
                if (row.content.length === 0) {
                    // This text is v1's actual tagger output. Retain its label-only turn
                    // before the baseline v2 converter would otherwise omit an empty row.
                    row.content.push({ type: "text", text: trailing.get(row.id).text })
                    prelabelled.add(row.id)
                }
            }
            const result = toLLMMessagesWithSources(job.rows, job.model)
            if (result.messages.length !== result.sources.length) throw new Error(job.name + ": converter source mismatch")
            const last = new Map(result.sources.map((id, index) => [id, index]))
            // Accepted host difference (Core ISC14184; director's preliminary-A1
            // ruling): remove the whole terminal placeholder suffix, never real
            // content. V1 instead supplied CP-042's terminal-user backstop.
            const end = result.messages.findLastIndex((message, index) => {
                const row = result.sources[index]
                const label = trailing.get(row)
                return message.role !== "assistant" || !prelabelled.has(row) ||
                    last.get(row) !== index || !label || message.content.length !== 1 ||
                    message.content[0].type !== "text" || message.content[0].text !== label.text
            })
            const suppressed = new Set(result.sources.slice(end + 1).map((row) => trailing.get(row)))
            const converted = result.messages.slice(0, end + 1).map((message, index) => {
                const row = result.sources[index]
                let content = message.content.map((part) => {
                    if (part.type !== "tool-result" || part.providerExecuted) return part
                    const label = tools.get(row + "\\0" + part.id)
                    if (!label) return part
                    if (part.result.type === "text") {
                        placed(label)
                        return { ...part, result: { ...part.result, value: part.result.value + label.text } }
                    }
                    if (part.result.type === "content") {
                        placed(label)
                        return { ...part, result: { ...part.result, value: [...part.result.value, { type: "text", text: label.text }] } }
                    }
                    return part
                })
                if (trailing.has(row) && last.get(row) === index) {
                    const label = trailing.get(row)
                    if (prelabelled.has(row)) {
                        if (!content.some((p) => p.type === "text" && p.text === label.text))
                            throw new Error(job.name + ": A1 label-only bridge lost its text: " + row)
                    } else content.push({ type: "text", text: label.text })
                    placed(label)
                }
                return {
                    ...(message.id === undefined ? {} : { id: message.id }),
                    role: message.role,
                    content: content.map((part) => ({
                        type: part.type,
                        ...(typeof part.text === "string" ? { text: part.text } : {}),
                        ...(["tool-call", "tool-result"].includes(part.type) ? { toolCallId: part.id } : {}),
                        ...(part.type === "tool-result" ? { output: part.result } : {}),
                    })),
                }
            })
            for (const [label, count] of placements) if (count !== (suppressed.has(label) ? 0 : 1))
                throw new Error(job.name + ": A1 label placement count " + count + ": " + JSON.stringify(label))
            return converted
        })
        console.log(JSON.stringify(outputs))
    `
    const result = JSON.parse(
        execFileSync(BUN, ["--no-env-file", "--no-install", "--eval", program], {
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

function converterProbe() {
    // The archive is immutable within this invocation. Avoid re-verifying every
    // source blob for each guard control; ordinary generation still verifies once.
    const prepared = converterSetup()
    const request = {
        name: "probe",
        rows: [{ id: "msg_probe", type: "user", text: "converter witness" }],
        labels: [] as any[],
        model: { providerID: "test", id: "model" },
        kept: {},
    }
    const [probe] = convertWithV2([request], prepared)
    assert.deepEqual(probe, [
        { id: "msg_probe", role: "user", content: [{ type: "text", text: "converter witness" }] },
    ])
    const empty = (id: string) => ({ id, type: "assistant", model: request.model, content: [] })
    const label = (messageID: string) => ({ kind: "trailing", messageID, text: "label" })
    const [terminal, followed, suffix, meaningful] = convertWithV2(
        [
            { ...request, rows: [empty("empty")], labels: [label("empty")] },
            {
                ...request,
                rows: [empty("empty"), ...request.rows],
                labels: [label("empty")],
            },
            {
                ...request,
                rows: [...request.rows, empty("empty"), empty("empty2")],
                labels: [label("empty"), label("empty2")],
            },
            {
                ...request,
                rows: [{ ...empty("content"), content: [{ type: "text", text: "real content" }] }],
                labels: [label("content")],
            },
        ],
        prepared,
    )
    assert.deepEqual(terminal, [], "a terminal label-only placeholder is not sent")
    assert.deepEqual(followed, [
        { id: "empty", role: "assistant", content: [{ type: "text", text: "label" }] },
        ...probe,
    ])
    assert.deepEqual(suffix, probe, "remove the whole empty suffix, not just its last row")
    assert.deepEqual(meaningful, [
        {
            id: "content",
            role: "assistant",
            content: [
                { type: "text", text: "real content" },
                { type: "text", text: "label" },
            ],
        },
    ])
    const refuses = (input: Omit<Conversion, "step">, reason: RegExp) =>
        assert.throws(
            () => convertWithV2([input], prepared),
            (error: any) => error.status !== 0 && reason.test(String(error.stderr)),
        )
    refuses(
        {
            ...request,
            labels: [
                { kind: "tool", messageID: "msg_probe", callID: "call_absent", text: "label" },
            ],
        },
        /A1 label placement count 0/,
    )
    refuses(
        {
            ...request,
            rows: [
                {
                    id: "msg_probe",
                    type: "assistant",
                    model: request.model,
                    content: [{ type: "text", text: "" }],
                },
            ],
            labels: [{ kind: "trailing", messageID: "msg_probe", text: "label" }],
        },
        /A1 unsupported trailing-label form/,
    )
    for (const fields of [
        { error: { type: "provider.internal", message: "probe error" } },
        { finish: "content-filter" },
        { snapshotNotice: { resumed: true } },
    ])
        refuses(
            {
                ...request,
                rows: [
                    {
                        id: "msg_probe",
                        type: "assistant",
                        model: request.model,
                        content: [],
                        ...fields,
                    },
                ],
                labels: [{ kind: "trailing", messageID: "msg_probe", text: "label" }],
            },
            /A1 unsupported trailing-label form/,
        )
    console.log(
        JSON.stringify({
            converter: V2,
            packages: 4,
            probe,
            positionControls: 4,
            negativeControls: 5,
        }),
    )
}

const conversionCases = new Set([
    "drop_empty",
    "hidden_raw_tail",
    "converter_original_empty",
    "strip_labels",
    "strip_deny",
    "label_hosted_only",
    "label_hosted_last",
    "carrier_checkpoint_order",
    "carrier_after_checkpoint",
    "cs2_multiple-parts-tool-row-omitted",
    "cs2_tool-pair-adjacent-edge",
    "cs2_compaction-edge-and-kept-text",
    "cs2_compaction-anchor-omitted",
    "cs2_native-inside-omission",
    "cs2_native-adjacent-omission",
    "cs2_malformed-native-omitted-reexpands",
    "cs2_local-reader-skips-native",
    "cs2_foreign-native-retirement-while-omitted",
    "cs2_all-rows-omitted",
])

/** Archive code never changes. node_modules is an independent lockfile install, not a junction. */
async function loadOracle(): Promise<Oracle> {
    const owner = JSON.parse(readFileSync(join(ORACLE, "owner.json"), "utf8"))
    assert.equal(owner.commit, V1)
    const marker = join(ORACLE, "archive-sha256.json")
    const archive = execFileSync(
        "git",
        [
            "-C",
            SOURCE,
            "-c",
            "core.autocrlf=false",
            "archive",
            V1,
            "--",
            "lib",
            "package.json",
            "package-lock.json",
            "tsconfig.json",
        ],
        { maxBuffer: 64 * 1024 * 1024 },
    )
    if (!existsSync(marker) || JSON.parse(readFileSync(marker, "utf8")).archive !== sha(archive)) {
        if (!existsSync(marker))
            assert.equal(
                existsSync(join(ORACLE, "lib")),
                false,
                "refuse an unverified pre-existing oracle",
            )
        execFileSync("tar", ["-xf", "-", "-C", ORACLE], { input: archive })
        writeFileSync(marker, JSON.stringify({ commit: V1, archive: sha(archive) }) + "\n")
    }
    // Comparing Git blobs, not mtime or a mutable canonical checkout, pins the executable oracle.
    const names = execFileSync(
        "git",
        [
            "-C",
            SOURCE,
            "ls-tree",
            "-r",
            "--name-only",
            V1,
            "--",
            "lib",
            "package.json",
            "package-lock.json",
            "tsconfig.json",
        ],
        { encoding: "utf8" },
    )
        .trim()
        .split("\n")
    for (const name of names) {
        assert.ok(!name.split("/").some((part) => part.startsWith(".env")))
        assert.equal(
            sha(readFileSync(join(ORACLE, name))),
            sha(
                execFileSync("git", ["-C", SOURCE, "show", `${V1}:${name}`], {
                    maxBuffer: 16 * 1024 * 1024,
                }),
            ),
            `oracle changed: ${name}`,
        )
    }
    if (!existsSync(join(ORACLE, "node_modules")))
        execFileSync("npm.cmd", ["ci", "--ignore-scripts", "--legacy-peer-deps"], {
            cwd: ORACLE,
            stdio: "inherit",
            shell: true,
        })
    // The archive intentionally has no generated prompt files. Only the pure v1
    // product composer is imported below; no description is presented to a model.
    const promptURL = pathToFileURL(join(ORACLE, "lib/prompts/index.ts")).href
    const promptStub = registerHooks({
        load(url, context, next) {
            return url === promptURL
                ? {
                      format: "module",
                      source: 'export const loadPrompt = () => ""',
                      shortCircuit: true,
                  }
                : next(url, context)
        },
    })
    const modules = await Promise.all(
        [
            "messages/apply-management.ts",
            "state/state.ts",
            "messages/utils.ts",
            "message-ids.ts",
            "messages/active-representation.ts",
            "state/output-authority-candidate-graph.ts",
            "messages/async-task-return.ts",
            "messages/overflow-protection.ts",
            "tools/compress-utils.ts",
            "tools/distill.ts",
            "ref-grammar.ts",
        ].map((name) => import(pathToFileURL(join(ORACLE, "lib", name)).href)),
    )
    promptStub.deregister()
    return Object.assign({}, ...modules)
}

const id = (s: string) => `msg_a1_${s}` as Row["message"]["id"]
function row(seq: number, name: string, type: string, extra: object = {}): Row {
    return {
        seq,
        message: decodeRow({
            id: id(name),
            type,
            time: { created: seq, ...(type === "assistant" ? { completed: seq + 1 } : {}) },
            ...(type === "assistant"
                ? { agent: "build", model: { providerID: "test", id: "model" }, content: [] }
                : {}),
            ...extra,
        }),
    }
}
function tool(
    call: string,
    name = "read",
    status = "completed",
    input: object = { path: "src/a.ts" },
    output = "Raw body. ".repeat(12),
): any {
    return {
        type: "tool",
        id: call,
        name,
        state: {
            status,
            input,
            ...(status === "completed"
                ? { content: [{ type: "text", text: output }] }
                : status === "error"
                  ? { error: { type: "tool.execution", message: "kept error" } }
                  : { metadata: {} }),
        },
        time: {
            created: 2,
            ...(status === "running" || status === "pending" ? {} : { completed: 3 }),
        },
    }
}
const basic = (prefix: string, item = tool("call_body"), siblings = true) => [
    row(1, `${prefix}_goal`, "user", { text: "Goal" }),
    row(2, `${prefix}_body`, "assistant", {
        content: [...(siblings ? [{ type: "text", text: "retained sibling" }] : []), item],
    }),
    row(5, `${prefix}_stage1`, "assistant", {
        content: [
            tool("call_stage1", "extract-distill", "completed", {
                targets: [{ id: "msg0001-body", distillation: "Source-derived product." }],
            }),
        ],
    }),
    row(8, `${prefix}_exec1`, "assistant", { content: [tool("call_exec1", "execute-management")] }),
]
const compression = (prefix: string) => {
    const rows = basic(prefix)
    rows[2] = row(5, `${prefix}_stage1`, "assistant", {
        content: [
            tool("call_stage1", "compress", "completed", {
                topic: "export",
                content: {
                    startId: "msg0001",
                    endId: "msg0001",
                    summary: "Source analysis and outstanding work.",
                },
            }),
        ],
    })
    return rows
}
const stateSlot = (): RecordsSession => {
    const slot = createIcmV2SessionState() as RecordsSession
    slot.policy = createSessionState()
    slot.policy.sessionId = SESSION
    slot.policy.contextAwareness.managementPhaseActive = true
    return slot
}

class Scenario {
    readonly steps: Step[] = []
    readonly conversions: Conversion[] = []
    readonly rows: Row[] = []
    readonly cfg = config()
    readonly slot = stateSlot()
    graph: OutputAuthorityCandidateGraph = createSessionState().outputAuthority
    regions: any = {}
    core!: Fake
    serial = 0
    session = SESSION
    carriers = new Map<number, string>()
    withheld = new Map<string, any>()
    regionEvidence: any = {}
    importing = false
    counter: any
    readonly skillProjections = new Map<string, string>()
    readonly oracleScope = ++oracleRun
    nativeRegion?: {
        messageID: string
        launch: string
        child: string
        body: string
        head: string
        tail: string
    }
    constructor(
        readonly name: string,
        readonly oracle: Oracle,
        readonly slice = "M1",
        readonly note = "",
    ) {}
    async start(rows: Row[], enroll = true) {
        this.rows.push(...rows)
        this.core = createFake(rows, { sessionID: SESSION })
        await this.core.domain.register({
            ...FOUNDATION_OWNER,
            labels: template,
            owns: async () => true,
        })
        this.importing = !enroll
        if (enroll) assert.equal(await this.core.drive.enroll(facts()), true)
        return this
    }
    async basis() {
        return readPolicyView(this.core.domain, this.session, this.slot, this.cfg, logger, "latest")
    }
    async append(value: Row) {
        this.rows.push(value)
        this.core.drive.append(value)
        this.steps.push({ op: "append", id: value.message.id })
    }
    async next(number: number, seq = 10 * number, executed = seq + 2) {
        await this.append(
            row(seq, `${this.name}_stage${number}`, "assistant", {
                content: [tool(`call_stage${number}`, "compress")],
            }),
        )
        await this.append(
            row(executed, `${this.name}_exec${number}`, "assistant", {
                content: [tool(`call_exec${number}`, "execute-management")],
            }),
        )
    }
    author(number = 1): CoreAuthor {
        const message = this.core.drive
            .snapshot()
            .rows.find(
                (r) =>
                    r.message.type === "assistant" &&
                    r.message.content.some(
                        (p: any) => p.type === "tool" && p.id === `call_exec${number}`,
                    ),
            )!
        return { kind: "tool-call", messageID: message.message.id, callID: `call_exec${number}` }
    }
    boundary(author: CoreAuthor): any {
        if (author.kind === "tool-call")
            return {
                kind: "tool-call",
                messageId: author.messageID,
                partId: `${author.messageID}#0`,
                callId: author.callID,
            }
        const tail = this.core.drive
            .snapshot()
            .rows.filter(
                (r) => r.message.type !== "assistant" || r.message.time.completed !== undefined,
            )
            .at(-1)!
        const parts =
            mapRows(
                this.session,
                [tail.message] as any,
                [
                    {
                        seq: tail.seq,
                        id: tail.message.id,
                        type: tail.message.type,
                        keepOnly: false,
                    },
                ] as any,
            ).messages[0]?.parts ?? []
        // The sweep's real v1 after-part boundary, not an invented executable call.
        if (author.kind === "operator")
            return { kind: "after-part", messageId: tail.message.id, partId: parts.at(-1)!.id }
        return {
            kind: "request-tail",
            messageId: tail.message.id,
            messageCreatedAt: (tail.message.time.created as any).epochMilliseconds,
            tailPartId: parts.at(-1)!.id,
            tailPartIndex: parts.length - 1,
            orderedPartIdsFingerprint: computeOrderedPartIdsFingerprint(parts.map((p) => p.id)),
        }
    }
    stage(basis: any, number = 1): any {
        const r = basis.view.rows.find((r: any) =>
            basis.mapped.messages
                .find((m: any) => m.info.id === r.id)
                ?.parts.some((p: any) => p.type === "tool" && p.callID === `call_stage${number}`),
        )
        return r ? authoredAt(basis.mapped, r.seq, `call_stage${number}`) : undefined
    }
    async change(
        edit: (finished: FinishedGraph, basis: any, author: CoreAuthor) => void,
        number = 1,
        author: Author = this.author(number),
    ) {
        const read = await this.basis()
        const finished: FinishedGraph = {
            graph: structuredClone(this.graph),
            regions: structuredClone(this.regions),
            state: { ...this.slot.ownerState },
        }
        const compilerAuthor = author.kind === "import" ? this.author(number) : author
        edit(finished, read.basis, compilerAuthor)
        // Preserve an independent source journal for the oracle, but give the
        // compiler production's normalized read-back prefix plus only this edit.
        // In particular, a previously accepted operator revision is CB-3 graded
        // on read and must not be spuriously re-emitted under a new author.
        const install: FinishedGraph = {
            ...structuredClone(finished),
            graph: structuredClone(read.basis.policyGraph.graph),
            regions: structuredClone(read.basis.policyGraph.regions),
        }
        assert.deepEqual(
            finished.graph.records.slice(0, this.graph.records.length),
            this.graph.records,
        )
        install.graph.records.push(
            ...structuredClone(finished.graph.records.slice(this.graph.records.length)),
        )
        const appendRevisions = (source: any, before: any, normalized: any, stream: boolean) => {
            for (const [key, value] of Object.entries(source) as [string, any][]) {
                const old = before[key],
                    oldRows = stream ? (old?.revisions ?? []) : (old ?? []),
                    rows = stream ? value.revisions : value
                assert.deepEqual(
                    rows.slice(0, oldRows.length),
                    oldRows,
                    `fixture edits append revisions: ${key}`,
                )
                if (!normalized[key])
                    normalized[key] = stream ? { renderFrom: value.renderFrom, revisions: [] } : []
                const into = stream ? normalized[key].revisions : normalized[key]
                into.push(...structuredClone(rows.slice(oldRows.length)))
            }
        }
        appendRevisions(
            finished.graph.outputs.revisions,
            this.graph.outputs.revisions,
            install.graph.outputs.revisions,
            true,
        )
        install.graph.nextCompressBlockId = finished.graph.nextCompressBlockId
        install.graph.legacyCompressedMessageIds = structuredClone(
            finished.graph.legacyCompressedMessageIds,
        )
        appendRevisions(finished.regions, this.regions, install.regions, false)
        const rename = new Map<string, string>()
        const remap = (v: any): any =>
            typeof v === "string"
                ? (rename.get(v) ?? v)
                : Array.isArray(v)
                  ? v.map(remap)
                  : v && typeof v === "object"
                    ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, remap(x)]))
                    : v
        const domain: RecordCore = {
            ...this.core.domain,
            commit: async (session, batch) => {
                for (const record of batch.records)
                    rename.set(record.id, `a1_${this.name}_${++this.serial}`)
                let normalized = remap(batch) as CoreCommit
                if (author.kind === "import") {
                    const groups = new Map<string, { author: any; records: string[] }>()
                    for (const record of normalized.records) {
                        const own: any =
                            record.kind === "omit" && record.unit
                                ? normalized.records.find((r) => r.id === record.unit)
                                : record
                        const source: any = finished.graph.records.find(
                            (r: any) => r.createdBlockId === (own.meta as any)?.blockId,
                        )
                        const commit =
                            source?.commit ??
                            Object.values(finished.graph.outputs.revisions)
                                .flatMap((stream) => stream.revisions)
                                .find(
                                    (r: any) =>
                                        r.authoredKey?.callId ===
                                        (own.meta as any)?.authored?.callId,
                                )?.commit
                        const value =
                            commit?.kind === "tool-call"
                                ? { messageID: commit.messageId, callID: commit.callId }
                                : { legacy: "own-row" }
                        const key = JSON.stringify(value)
                        if (!groups.has(key)) groups.set(key, { author: value, records: [] })
                        groups.get(key)!.records.push(record.id)
                    }
                    normalized = {
                        ...normalized,
                        author,
                        groups: [...groups.values()],
                        labels: template,
                    } as unknown as CoreCommit
                }
                this.steps.push({ op: "commit", input: json(normalized), expect: { ok: true } })
                const result = await this.core.domain.commit(session, normalized)
                assert.equal(result.ok, true, `${this.name}: ${JSON.stringify(result)}`)
                for (const record of normalized.records)
                    if (record.kind === "carrier")
                        this.carriers.set((record.meta as any).blockId, record.id)
                return result
            },
        }
        const written = await commitFinishedGraph(
            domain,
            this.session,
            this.slot,
            read.basis,
            install,
            compilerAuthor,
            {
                revalue: async () => {
                    throw Error("unexpected normalization")
                },
            },
        )
        assert.equal(written.result.ok, true)
        this.graph = finished.graph
        this.regions = finished.regions
    }
    async output(
        representation: any,
        number = 1,
        call = "call_body",
        author = this.author(number),
    ) {
        const body = representation.kind === "extract-distill" ? representation.text : undefined
        if (author.kind === "tool-call" || author.kind === "preparation") {
            const b = (await this.basis()).basis,
                parent = b.mapped.messages.find((m: any) =>
                    m.parts.some((p: any) => p.type === "tool" && p.callID === call),
                )
            const ordinal = b.view.rows.find((r: any) => r.id === parent?.info.id)?.ordinal
            const calls = b.mapped.messages.flatMap((m: any) =>
                m.parts.filter((p: any) => p.type === "tool").map((p: any) => p.callID),
            )
            const ref = `msg${String(ordinal).padStart(4, "0")}-${this.oracle.mintCallIdFragment(call, calls)}`
            await this.stageInput(
                number,
                representation.kind === "prune" ? "prune" : "extract-distill",
                representation.kind === "prune"
                    ? { ids: [ref] }
                    : { targets: [{ id: ref, distillation: body }] },
            )
        }
        if (body !== undefined)
            representation = {
                ...representation,
                text: this.oracle.buildReplacementText(undefined, body),
            }
        await this.change(
            (f, b) => {
                ;(f.graph.outputs.revisions[call] ??= {
                    renderFrom: 0,
                    revisions: [],
                }).revisions.push({
                    representation,
                    source:
                        author.kind === "operator"
                            ? "sweep"
                            : representation.kind === "prune"
                              ? "prune"
                              : "extract-distill",
                    commit: this.boundary(author),
                    ...(author.kind !== "operator" && this.stage(b, number)
                        ? { authoredKey: this.stage(b, number) }
                        : {}),
                })
            },
            number,
            author,
        )
    }
    async exact(
        omitted: string[],
        anchor = omitted[0],
        number = 1,
        consumed: number[] = [],
        retained: string[] = [],
        induced: string[] = [],
    ) {
        const b = (await this.basis()).basis
        const selected = b.view.rows.filter(
            (r: any) => omitted.includes(r.id) || retained.includes(r.id),
        )
        const ref = (raw: string) =>
            `msg${String(b.view.rows.find((r: any) => r.id === raw)?.ordinal).padStart(4, "0")}`
        const start = selected.length ? ref(anchor) : `b${consumed[0]}`
        const lastConsumed = consumed
            .map((n) => ({
                n,
                seq:
                    b.view.rows.find(
                        (row: any) =>
                            row.id ===
                            (this.graph.records.find((r: any) => r.createdBlockId === n) as any)
                                ?.anchorMessageId,
                    )?.seq ?? -1,
            }))
            .sort((a, b) => a.seq - b.seq)
            .at(-1)
        const end =
            lastConsumed && lastConsumed.seq > (selected.at(-1)?.seq ?? -1)
                ? `b${lastConsumed.n}`
                : selected.length
                  ? ref(selected.at(-1)!.id)
                  : `b${consumed.at(-1)}`
        const summary =
            this.slice === "M2" && (this.name === "ds07" || this.name.startsWith("placeholders"))
                ? "Source analysis and outstanding work. ".repeat(100)
                : `Exported summary ${this.graph.nextCompressBlockId}.`
        const calls = b.mapped.messages.flatMap((m: any) =>
            m.parts.filter((p: any) => p.type === "tool").map((p: any) => p.callID),
        )
        const preserve = retained.flatMap((raw) => {
            const message = b.mapped.messages.find((m: any) => m.info.id === raw)!,
                held = message.parts.filter(
                    (p: any) => p.type === "tool" && !induced.includes(p.callID),
                )
            return held.length
                ? held.map(
                      (p: any) => `${ref(raw)}-${this.oracle.mintCallIdFragment(p.callID, calls)}`,
                  )
                : [ref(raw)]
        })
        await this.stageInput(number, "compress", {
            topic: "export",
            content: { startId: start, endId: end, summary },
            ...(consumed.length ? { replace: consumed.map((n) => `b${n}`) } : {}),
            ...(preserve.length ? { preserve } : {}),
        })
        await this.change((f, b, author) => {
            const block = f.graph.nextCompressBlockId
            const sources = b.mapped.messages
                .filter((m: any) => omitted.includes(m.info.id) || retained.includes(m.info.id))
                .map((m: any) => m.info.id)
            const record: any = {
                kind: "exact-compress",
                createdBlockId: block,
                authoredKey: this.stage(b, number),
                selectedSourceMessageIds: sources,
                removableMessageIds: omitted,
                retainedMessageIds: retained,
                omittedMessageIds: [
                    ...new Set([
                        ...omitted,
                        ...consumed.flatMap(
                            (n) =>
                                (f.graph.records.find((r: any) => r.createdBlockId === n) as any)
                                    .omittedMessageIds ?? [],
                        ),
                    ]),
                ],
                marginallyNewlyOmittedMessageIds: omitted,
                outputEffects: b.mapped.messages
                    .filter((m: any) => omitted.includes(m.info.id) || retained.includes(m.info.id))
                    .flatMap((m: any) =>
                        m.parts
                            .filter(
                                (p: any) =>
                                    p.type === "tool" &&
                                    (omitted.includes(m.info.id) || induced.includes(p.callID)),
                            )
                            .map((p: any) => ({
                                callId: p.callID,
                                parentMessageId: m.info.id,
                                disposition: omitted.includes(m.info.id)
                                    ? "subsumed-by-parent-removal"
                                    : "surviving-revision",
                                ...(omitted.includes(m.info.id)
                                    ? {}
                                    : { parentBases: ["authored-retained"] }),
                            })),
                    ),
                anchorMessageId: anchor,
                storedSummary: this.oracle.addCompressedBlockHeader(block, summary),
                consumedBlocks: consumed.map((n) => {
                    const p: any = f.graph.records.find((r: any) => r.createdBlockId === n)
                    return {
                        blockId: n,
                        producerKind: p.kind,
                        anchorMessageId: p.anchorMessageId,
                        storedSummaryFingerprint: computeStoredSummaryFingerprint(p.storedSummary),
                    }
                }),
                preserveEvidence: b.mapped.messages
                    .filter((m: any) => retained.includes(m.info.id))
                    .flatMap((m: any) =>
                        m.parts
                            .filter((p: any) => p.type === "tool" && !induced.includes(p.callID))
                            .map((p: any) => ({
                                callId: p.callID,
                                parentMessageId: m.info.id,
                                reason: "authored-preserve",
                            })),
                    ),
                commit: this.boundary(author),
                originProof: {
                    kind: "bound-candidate",
                    originBoundFingerprint: "a1-synthetic-finished-graph",
                },
                forkLineage: [],
                recordIntegrityFingerprint: "",
            }
            record.recordIntegrityFingerprint = computeCandidateRecordIntegrity(record)
            f.graph.records.push(record)
            for (const call of induced)
                (f.graph.outputs.revisions[call] ??= {
                    renderFrom: 0,
                    revisions: [],
                }).revisions.push({
                    representation: { kind: "prune" },
                    source: "compress-induced",
                    commit: this.boundary(author),
                    authoredKey: record.authoredKey,
                })
            f.graph.nextCompressBlockId++
            ;(f.state as any).blockLabelHighWater = block
        }, number)
    }
    async hide(block: number, number = 2) {
        await this.stageInput(number, "prune", { ids: [`b${block}`] })
        await this.change((f, b, author) => {
            const p: any = f.graph.records.find((r: any) => r.createdBlockId === block)
            const record: any = {
                kind: "block-removal",
                createdBlockId: f.graph.nextCompressBlockId++,
                authoredKey: this.stage(b, number),
                consumedBlocks: [
                    {
                        blockId: block,
                        producerKind: p.kind,
                        anchorMessageId: p.anchorMessageId,
                        storedSummaryFingerprint: computeStoredSummaryFingerprint(p.storedSummary),
                    },
                ],
                commit: this.boundary(author),
                originProof: { kind: "bound-candidate", originBoundFingerprint: "a1-hide" },
                forkLineage: [],
                recordIntegrityFingerprint: "",
            }
            record.recordIntegrityFingerprint = recomputeRecordIntegrity(record)
            f.graph.records.push(record)
            ;(f.state as any).blockLabelHighWater = record.createdBlockId
        }, number)
    }
    async floor(ids: string[]) {
        await this.change((f, b) => {
            const keep = new Set(b.view.rows.filter((r: any) => r.keepOnly).map((r: any) => r.id))
            f.graph.legacyCompressedMessageIds.push(...ids.filter((id) => !keep.has(id)))
        })
    }
    /** Fixture assembly only; exported initial/append rows already carry these final call bytes. */
    async stageInput(number: number, name: string, input: object) {
        const snapshot = this.core.drive.snapshot()
        for (const rows of [this.rows, snapshot.rows])
            for (const row of rows) {
                if (row.message.type !== "assistant") continue
                for (const item of row.message.content)
                    if (item.type === "tool" && item.id === `call_stage${number}`) {
                        ;(item as any).name = name
                        ;(item.state as any).input = structuredClone(input)
                    }
            }
        this.core = createFake([], { sessionID: this.session, snapshot })
        await this.core.domain.register({
            ...FOUNDATION_OWNER,
            labels: template,
            owns: async () => true,
        })
    }
    async supplement(records: ContextRecord[], retire: string[] = [], labels?: typeof template) {
        const view = await this.core.domain.view(this.session, { presented: false })
        const input: any = {
            base: view.revision,
            author: { kind: "preparation" },
            records,
            ...(retire.length ? { retire } : {}),
            ...(labels ? { labels } : {}),
        }
        const result = await this.core.domain.commit(this.session, input)
        assert.equal(result.ok, true, JSON.stringify(result))
        this.steps.push({ op: "commit", input, expect: { ok: true } })
    }
    async restart() {
        this.core = createFake([], {
            sessionID: this.session,
            snapshot: this.core.drive.snapshot(),
        })
        await this.core.domain.register({
            ...FOUNDATION_OWNER,
            labels: template,
            owns: async () => true,
        })
        this.steps.push({ op: "restart" })
    }
    async fork() {
        const input = {
            sessionID: `ses_a1_fork_${this.name}` as typeof SESSION,
            eventID: `evt_a1_${this.name}`,
            through: Math.max(...this.rows.map((r) => r.seq)),
        }
        const fork = this.core.drive.fork(input),
            ids = new Map(fork.event.rows)
        const remap = (v: any): any => {
            if (typeof v === "string") {
                for (const [old, next] of ids)
                    if (v === old || v.startsWith(`${old}#`)) return next + v.slice(old.length)
                return v
            }
            return Array.isArray(v)
                ? v.map(remap)
                : v && typeof v === "object"
                  ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, remap(x)]))
                  : v
        }
        this.graph = remap(this.graph)
        for (const r of this.graph.records)
            if (r.kind !== "recorded-v6-exact-compress")
                r.recordIntegrityFingerprint =
                    r.kind === "exact-compress"
                        ? computeCandidateRecordIntegrity(r)
                        : recomputeRecordIntegrity(r)
        this.session = input.sessionID
        this.core = createFake([], { sessionID: this.session, snapshot: fork.snapshot })
        await this.core.domain.register({
            ...FOUNDATION_OWNER,
            labels: template,
            owns: async () => true,
        })
        this.steps.push({ op: "fork", input })
    }
    async reject(
        records: ContextRecord[],
        codes: string[],
        author: CoreAuthor = this.author(),
        extra: object = {},
    ) {
        const view = await this.core.domain.view(this.session, { presented: false })
        const input: any = { base: view.revision, author, records, ...extra }
        const result = await this.core.domain.commit(this.session, input)
        assert.equal(result.ok, false, `${this.name}: negative accepted`)
        if (!result.ok)
            assert.deepEqual(
                [...new Set(result.rejected.map((r) => r.code))].sort(),
                [...codes].sort(),
            )
        this.steps.push({
            op: "commit",
            input,
            ...("base" in extra ? { base: input.base } : {}),
            expectCodes: codes,
        })
    }
    /** Executes v1 over worktree-ICM mappings/state: conditional rendering, NOT an independent v1 oracle (§9). */
    async projection(boundary?: Boundary, population?: { lo: number; hi: number }): Promise<any> {
        const stored = this.core.drive.snapshot().rows
        let nextOrdinal = 0
        const metadata = stored.map((r) => ({
            seq: r.seq,
            id: r.message.id,
            type: r.message.type,
            ...([
                "user",
                "synthetic",
                "skill",
                "shell",
                "location-switched",
                "assistant",
                "compaction",
            ].includes(r.message.type)
                ? { ordinal: nextOrdinal++ }
                : {}),
            keepOnly: false,
        }))
        const mapped = mapRows(this.session, stored.map((r) => r.message) as any, metadata as any)
        for (const m of mapped.messages)
            if (m.info.role === "user")
                Object.assign(m.info, {
                    agent: "build",
                    model: { providerID: "test", modelID: "model" },
                })
        // Native subagent producer -> v1's actual task-start/return grammar. Only the
        // envelope changes vocabulary; v1 decides and writes the body product.
        if (this.nativeRegion) {
            const spec = this.nativeRegion
            const launch = mapped.messages
                .flatMap((m) => m.parts)
                .find((p: any) => p.type === "tool" && p.callID === spec.launch) as any
            launch.tool = "task"
            launch.id = `prt_a1_launch_${spec.launch}`
            launch.state.output = this.oracle.taskStartStubPrefix(spec.child) + "</task>"
            launch.state.metadata = {
                background: true,
                sessionId: spec.child,
                jobId: spec.child,
                parentSessionId: this.session,
            }
            const callback = mapped.messages.find((m) => m.info.id === spec.messageID)!
            callback.parts[0].id = `prt_a1_callback_${spec.messageID}`
            ;(callback.parts[0] as any).text =
                this.oracle.callbackEnvelopePrefix(spec.child, "completed") +
                spec.body +
                this.oracle.callbackEnvelopeSuffix("completed")
        }
        const state = this.oracle.createSessionState()
        state.sessionId = `${this.session}/a1/${this.oracleScope}` // isolate v1's process-only CP-077 memo across generator runs.
        state.outputAuthority = structuredClone(this.graph)
        state.manage.regionRevisions = structuredClone(this.regions)
        state.manage.regionEvidence = structuredClone(this.regionEvidence)
        if (this.nativeRegion) {
            const m = mapped.messages.find((m) => m.info.id === this.nativeRegion!.messageID)!,
                outcome = this.oracle.classifyAsyncCallbacks(mapped.messages).get(m.info.id)
            assert.equal(
                outcome?.kind,
                "classified",
                "v1-native-region adapter must positively classify",
            )
            const target = {
                kind: "async-task-return-region",
                parentMessageId: m.info.id,
                partId: m.parts[0].id,
                region: outcome.value.regionTag,
            }
            const oldKey = this.oracle.asyncRegionKey({ ...target, partId: `${m.info.id}#0` }),
                newKey = this.oracle.asyncRegionKey(target)
            state.manage.regionRevisions[newKey] = state.manage.regionRevisions[oldKey]
            delete state.manage.regionRevisions[oldKey]
            state.manage.regionEvidence[this.oracle.asyncRegionKey(target)] = {
                target,
                witness: outcome.witness,
                sourceDescription: "native work",
            }
        }
        state.overflowWithheldCallIds = new Set(this.withheld.keys())
        state.overflowWithheldOutputs = new Map(this.withheld)
        // Core owns native selection. Feed exactly that population to v1, not Core's presentation.
        const selected = boundary === undefined ? undefined : select(stored, boundary)
        const interval =
            population ?? (selected && { lo: selected.boundary, hi: Number.MAX_SAFE_INTEGER })
        const skipped = new Set(selected?.skipped ?? [])
        if (interval) {
            // Historical reader-selected oracle state. C0 differential agreement does
            // NOT establish v1 correspondence; report §9 inventories this dependency.
            const domain: RecordCore = population
                ? {
                      ...this.core.domain,
                      view: async (session, opts: any) => {
                          const v = await this.core.domain.view(session, opts)
                          return { ...v, population: { boundary: population.lo, skipped: [] } }
                      },
                  }
                : this.core.domain
            const policy = await readPolicyView(
                domain,
                this.session,
                stateSlot(),
                this.cfg,
                logger,
                boundary ?? "latest",
            )
            state.outputAuthority = structuredClone(policy.basis.policyGraph.graph)
            state.manage.regionRevisions = structuredClone(policy.basis.policyGraph.regions)
            state.manage.regionEvidence = structuredClone(policy.basis.policyGraph.evidence)
        }
        // Non-plugin row carriers (controls and background shells) remain source rows in the inverse mapping.
        // Render first over authoritative raw: the metadata donor and commit-survival
        // source can be outside a kept/model population. Select the shown population after.
        const messages = structuredClone(mapped.messages)
        this.oracle.stripHallucinations(
            messages.map((m) => ({
                ...m,
                parts: m.parts.filter((p: any) => {
                    const r = m.host?.row
                    return p.type === "text"
                        ? r?.type !== "location-switched" && !r?.nativeWindow && !r?.reasoningAsText
                        : p.type === "tool" && p.metadata?.providerExecuted !== true
                }),
            })),
        )
        const rendered = this.oracle.applyManagement(
            state,
            logger,
            this.cfg,
            messages,
            this.counter ? { overflowCounter: this.counter } : {},
        )
        if (this.withheld.size)
            this.oracle.applyOverflowProtection(
                state,
                logger,
                this.cfg,
                messages,
                rendered.view.omittedMessageIds,
                undefined,
                rendered.resolveUnwithheldActive,
            )
        const unlabelled = structuredClone(messages)
        // Core ordinals are the v1 mapping's explicit numbering input; native row types without a
        // v1 message consume their assigned ordinal too. Never derive numbering from shown rows.
        for (const r of metadata) {
            if (r.ordinal === undefined) continue
            state.messageRefs.byRawId.set(r.id, `msg${String(r.ordinal).padStart(4, "0")}`)
            state.messageRefs.byRef.set(`msg${String(r.ordinal).padStart(4, "0")}`, r.id)
        }
        // v2 hosted tools have no plugin-editable v1 tool body; remove them from the
        // tagger's candidate list (not from the expected source row).
        const tagView = messages.map((m) => ({
            ...m,
            parts: m.parts.filter(
                (p: any) => p.type !== "tool" || p.metadata?.providerExecuted !== true,
            ),
        }))
        this.oracle.insertMessageIdContext(state, this.cfg, logger, tagView)
        const labels: any[] = []
        const projected: { seq: number; message: any }[] = []
        const byID = new Map(stored.map((r) => [r.message.id as string, r]))
        for (const m of unlabelled) {
            const raw = byID.get(m.info.id)
            const summary = /^msg_icm_summary_/.test(m.info.id)
            const textParts = m.parts.filter((p: any) => p.type === "text") as any[]
            const summaryBlock = summary
                ? Number(
                      textParts
                          .map((p) => p.text)
                          .join("")
                          .match(/<icm-id>b(\d+)<\/icm-id>/)?.[1],
                  )
                : undefined
            const summaryAnchor =
                summaryBlock === undefined
                    ? undefined
                    : (
                          this.graph.records.find(
                              (r: any) => r.createdBlockId === summaryBlock,
                          ) as any
                      )?.anchorMessageId
            const sourceSeq = raw?.seq ?? byID.get(summaryAnchor)?.seq
            if (
                sourceSeq !== undefined &&
                (skipped.has(sourceSeq) ||
                    (interval && (sourceSeq < interval.lo || sourceSeq > interval.hi)))
            )
                continue
            let out: any
            if (summary) {
                const content = textParts.map((p) => p.text).join("")
                const block = Number(content.match(/<icm-id>b(\d+)<\/icm-id>/)?.[1])
                out = { id: `ctx_${this.carriers.get(block)}`, type: "synthetic", text: content }
            } else {
                assert.ok(raw, `unmapped v1 result ${m.info.id}`)
                out = json(raw.message)
                if (out.type === "assistant") {
                    out.content = m.parts.flatMap((p: any) => {
                        if (p.type === "text" || p.type === "reasoning") {
                            const original = (raw.message as any).content.find(
                                (_: any, n: number) => `${m.info.id}#${n}` === p.id,
                            )
                            return [
                                {
                                    ...original,
                                    type: p.type,
                                    text: p.text,
                                    ...(original?.text !== p.text ? { native: undefined } : {}),
                                },
                            ]
                        }
                        if (p.type !== "tool") return []
                        const original = (raw.message as any).content.find(
                            (p0: any) => p0.type === "tool" && p0.id === p.callID,
                        )
                        const value = json(original)
                        value.state.input = p.state.input
                        if (
                            p.state.status === "completed" &&
                            p.callID !== this.nativeRegion?.launch
                        ) {
                            if (
                                p.state.output !==
                                (original.state.content ?? [])
                                    .filter((c: any) => c.type === "text")
                                    .map((c: any) => c.text)
                                    .join("\n\n")
                            ) {
                                const first = original.state.content.findIndex(
                                    (c: any) => c.type === "text",
                                )
                                value.state.content = original.state.content.flatMap(
                                    (c: any, n: number) =>
                                        c.type === "file"
                                            ? [c]
                                            : n === first
                                              ? [{ type: "text", text: p.state.output }]
                                              : [],
                                )
                                if (first === -1)
                                    value.state.content.unshift({
                                        type: "text",
                                        text: p.state.output,
                                    })
                            }
                        }
                        return [value]
                    })
                    // V1's tagger adds a label-only turn to an emptied assistant.
                    // C0 v0.25 now preserves this row and its trailing-label plan.
                } else if (out.type === "compaction" && out.status === "completed")
                    out.summary = textParts.map((p) => p.text).join("")
                else if ("text" in out) {
                    const shell = mapped.shells.get(m.info.id)
                    out.text = shell
                        ? shell.head + (m.parts[0] as any).state.output + shell.tail
                        : (out.type === "user"
                              ? textParts.filter((p) => p.id === m.host?.row.textPartID)
                              : textParts
                          )
                              .map((p) => p.text)
                              .join("")
                    if (out.type === "user" && Array.isArray(out.skills))
                        for (let n = 0; n < out.skills.length; n++) {
                            const part = textParts.find((p) => p.id === `${m.info.id}#${n}`)
                            if (part) {
                                out.skills[n].text = part.text
                                this.skillProjections.set(`${m.info.id}/skill/${n}`, part.text)
                            }
                        }
                    if (this.nativeRegion?.messageID === m.info.id) {
                        const prefix = this.oracle.callbackEnvelopePrefix(
                                this.nativeRegion.child,
                                "completed",
                            ),
                            suffix = this.oracle.callbackEnvelopeSuffix("completed")
                        out.text =
                            this.nativeRegion.head +
                            out.text.slice(prefix.length, -suffix.length) +
                            this.nativeRegion.tail
                    }
                }
            }
            const block = summary
                ? Number(
                      textParts
                          .map((p) => p.text)
                          .join("")
                          .match(/<icm-id>b(\d+)<\/icm-id>/)?.[1],
                  )
                : undefined
            const anchor =
                block === undefined
                    ? undefined
                    : (this.graph.records.find((r: any) => r.createdBlockId === block) as any)
                          ?.anchorMessageId
            projected.push({ seq: raw?.seq ?? byID.get(anchor)?.seq ?? -1, message: out })
            const tagged = tagView.find((x: any) => x.info.id === m.info.id)
            if (!tagged || summary) continue
            const changed = tagged.parts.find(
                (p: any) =>
                    p.type === "tool" &&
                    p.state.status === "completed" &&
                    p.state.output !==
                        (m.parts.find((x: any) => x.id === p.id) as any)?.state?.output,
            ) as any
            if (changed) {
                const before = (m.parts.find((p: any) => p.id === changed.id) as any).state.output
                const tag = changed.state.output.slice(before.length)
                if (mapped.shells.has(m.info.id))
                    labels.push({ messageID: m.info.id, kind: "trailing", text: tag })
                else {
                    const content = out.content.find(
                        (p: any) => p.type === "tool" && p.id === changed.callID,
                    ).state.content
                    labels.push({
                        messageID: m.info.id,
                        kind: "tool",
                        callID: changed.callID,
                        format:
                            content.length === 1 && content[0].type === "text" ? "text" : "content",
                        text: tag,
                    })
                }
            } else {
                const added = tagged.parts.filter(
                    (p: any) => !m.parts.some((x: any) => p.id === x.id) && p.type === "text",
                )
                if (added.length)
                    labels.push({
                        messageID: m.info.id,
                        kind: "trailing",
                        text: added.map((p: any) => p.text).join(""),
                    })
            }
        }
        // Rows with no ICM policy representation are host controls: v1 never edits them.
        for (const r of stored)
            if (
                !mapped.messages.some((m) => m.info.id === r.message.id) &&
                !skipped.has(r.seq) &&
                (!interval || (r.seq >= interval.lo && r.seq <= interval.hi))
            )
                projected.push({ seq: r.seq, message: json(r.message) })
        // Mapped order is v1's order; host-only controls are inserted at their raw seq seam.
        projected.sort((a, b) => a.seq - b.seq)
        return json({ rows: projected, labels })
    }
    async expected(boundary?: Boundary, population?: { lo: number; hi: number }) {
        const projection = await this.projection(boundary, population)
        return json({
            rows: projection.rows.map((r: any) => summarize(r.message)),
            labels: projection.labels,
        })
    }
    async present(boundary?: Boundary, population?: { lo: number; hi: number }, ids?: string[]) {
        const projection = await this.projection(boundary, population)
        const expected = {
            rows: projection.rows.map((r: any) => summarize(r.message)),
            labels: projection.labels,
        }
        if (ids) {
            expected.rows = expected.rows.filter((r: any) => ids.includes(r.id))
            expected.labels = expected.labels.filter((r: any) => ids.includes(r.messageID))
        }
        this.steps.push({
            op: "present",
            ...(boundary === undefined ? {} : { boundary }),
            ...(population ? { population } : {}),
            ...(ids ? { ids } : {}),
            expect: expected,
        })
        if (
            !ids &&
            !population &&
            (conversionCases.has(this.name) ||
                this.name.startsWith("attachments_") ||
                this.name.startsWith("kept_cut_") ||
                this.name.startsWith("compaction_"))
        ) {
            const kept: Record<string, any[]> = {}
            const stored = this.core.drive.snapshot().rows
            for (const row of projection.rows) {
                const message = row.message
                if (
                    message.type !== "compaction" ||
                    message.status !== "completed" ||
                    message.native?.messages !== undefined
                )
                    continue
                const start = stored.find((r) => r.message.id === message.metadata?.keepID)
                if (!start || start.seq >= row.seq) continue
                const historical = await this.projection(undefined, {
                    lo: start.seq,
                    hi: row.seq - 1,
                })
                kept[message.id] = historical.rows.map((r: any) => r.message)
            }
            const step: Step = {
                op: "convert",
                ...(boundary === undefined ? {} : { boundary }),
                expect: { converted: [] },
            }
            this.steps.push(step)
            this.conversions.push({
                name: this.name,
                step,
                rows: projection.rows.map((r: any) => r.message),
                labels: projection.labels,
                model:
                    typeof boundary === "object" ? boundary : { providerID: "test", id: "model" },
                kept,
            })
        }
    }
    async revert(boundary: number) {
        await this.core.drive.revert(boundary)
        this.steps.push({ op: "revert", boundary })
    }
    finish(): Case {
        const notes = [this.note]
        if (this.skillProjections.size)
            notes.push(
                `C0 summarize compares user skills. The present expectation includes actual v1-derived stripped skill bytes: ${JSON.stringify([...this.skillProjections])}`,
            )
        if (this.conversions.length)
            notes.push(
                `convert steps are real-Core-only. Expectations run archived v2 toLLMMessagesWithSources at ${V2} over v1-derived presented rows, then lower v1 label plans. V1's label-only turns are retained before conversion. Kept text uses v2's actual formatter over v1-derived kept-population rows; actual kept-start/cut selection remains a real-Core obligation.`,
            )
        if (this.name.startsWith("attachments_"))
            notes.push(
                "Structured-output label placement is CP-ctx-074 §2.7's v2 extension: a separate final text item, unlike v1's tag inside the first text item before media. convert checks Core-rule conformance, not v1 host-byte equality.",
            )
        if (this.name.startsWith("label_hosted_"))
            notes.push(
                "Hosted labels follow CP-ctx-074 §§2.7/6.4's v2 binding of v1's rule: provider-executed parts are filtered only from the v1 tagger's binding view. This checks Core's adopted binding, not raw-v1 placement on the same supplied hosted parts; whether v1's host stored that part shape is unverified.",
            )
        if (this.name === "hidden_raw_tail")
            notes.push(
                "Accepted host difference after preliminary real-Core A1 (Core ISC14184; ICM director ruling): convert drops a label-only placeholder suffix only when it would end the sent request, avoiding assistant-prefill rejection. Nonterminal placeholders stay. V1 used CP-042's terminal-user backstop instead. Raw rows, present labels and ordinals do not change.",
            )
        return {
            name: this.name,
            slice: this.slice,
            rows: this.rows
                .filter((r) => !this.steps.some((s) => s.op === "append" && s.id === r.message.id))
                .map((r) => r.message.id),
            steps: this.steps,
            ...(this.importing ? { enroll: false } : {}),
            ...(notes.some(Boolean) ? { note: notes.filter(Boolean).join(" ") } : {}),
        }
    }
}

/** The suite owns fixtureRows(). Replace only its imported JSON data in memory, never its source. */
export async function fakeRun(data: Export, runExternal = false) {
    const packs: any[] = [fixtures, audit, consumer, reaudit]
    const saved = packs.map((p) => p.rows)
    const passed: string[] = [],
        failures: { name: string; error: string }[] = [],
        external: string[] = [],
        realCoreOnly: { name: string; steps: number[] }[] = []
    try {
        packs.forEach((p, n) => {
            p.rows = n === 0 ? data.rows : []
        })
        for (const fixture of data.cases) {
            const conversionSteps = fixture.steps.flatMap((step, index) =>
                step.op === "convert" ? [index] : [],
            )
            if (conversionSteps.length)
                realCoreOnly.push({ name: fixture.name, steps: conversionSteps })
            if (!runExternal && fixture.slice !== "M1") {
                external.push(fixture.name)
                continue
            }
            const adapter: ContractAdapter = {
                create: async (rows, enroll) =>
                    wrap(createFake(rows, { sessionID: SESSION }), enroll, SESSION),
                restart: async (host) =>
                    wrap(
                        createFake([], {
                            sessionID: host.sessionID,
                            snapshot: (host as any).snapshot(),
                        }),
                        false,
                        host.sessionID,
                    ),
            }
            async function wrap(
                core: Fake,
                enroll: boolean,
                sessionID: typeof SESSION,
            ): Promise<Harness> {
                let floor: any
                const events: any[] = []
                const notices: any[] = []
                await core.domain.register({
                    ...FOUNDATION_OWNER,
                    labels: data.template,
                    owns: async () => true,
                    hooks: {
                        ...FOUNDATION_OWNER.hooks,
                        lifecycle: async (e) => {
                            events.push(e)
                        },
                        preRender: async (e) => {
                            notices.push(e.notices)
                        },
                        floor: async () => floor,
                    },
                })
                if (enroll) await core.drive.enroll(facts())
                const host: any = {
                    sessionID,
                    domain: core.domain,
                    asOwner: core.asOwner,
                    snapshot: core.drive.snapshot,
                    scriptFloor: (value: any) => {
                        floor = value
                    },
                    invalidations: () => 0,
                    events: () => events,
                    notices: () => notices,
                    drive: {
                        ...core.drive,
                        revert: async (n: number) => core.drive.revert(n),
                        fork: async (input: any) => {
                            const fork = core.drive.fork(input)
                            return wrap(
                                createFake([], {
                                    sessionID: input.sessionID,
                                    snapshot: fork.snapshot,
                                }),
                                false,
                                input.sessionID,
                            )
                        },
                    },
                }
                return host
            }
            try {
                // convert is observational. Keep every supported step of its case
                // on the unchanged C0 dispatcher, rather than skipping the whole case.
                await runContracts(adapter, undefined, [
                    { ...fixture, steps: fixture.steps.filter((step) => step.op !== "convert") },
                ])
                passed.push(fixture.name)
            } catch (error) {
                failures.push({ name: fixture.name, error: String(error) })
            }
        }
    } finally {
        packs.forEach((p, n) => {
            p.rows = saved[n]
        })
    }
    return { passed, failures, external, realCoreOnly }
}

function cs2Rows(): { name: string; rows: Row[]; omit: number[][]; boundary?: Boundary }[] {
    const model = { providerID: "test", id: "synthetic" } as Boundary
    const native = [{ role: "user", content: [{ type: "text", text: "NATIVE WINDOW" }] }]
    const user = (name: string, seq: number, text: string) =>
        row(seq, `cs2_${name}_${seq}`, "user", { text })
    const checkpoint = (
        name: string,
        seq: number,
        summary: string,
        metadata: object = {},
        messages?: unknown,
        foreign = false,
    ) =>
        row(seq, `cs2_${name}_${seq}`, "compaction", {
            status: "completed",
            reason: "manual",
            summary,
            model: foreign ? { providerID: "other", id: "different" } : model,
            metadata,
            ...(messages === undefined ? {} : { native: { messages } }),
        })
    const assistant = (name: string, seq: number, call: number) =>
        row(seq, `cs2_${name}_${seq}`, "assistant", {
            model,
            content: [
                { type: "text", text: "Inspecting the evidence.\n" },
                { type: "reasoning", text: "Check implications.\n" },
                tool(
                    `call_${call}`,
                    "read",
                    "completed",
                    { filePath: `src/file${call}.ts` },
                    "Result line 0123456789\n",
                ),
            ],
        })
    const specs: ReturnType<typeof cs2Rows> = []
    const add = (
        name: string,
        make: (n: string) => Row[],
        omit: number[][],
        boundary: Boundary = model,
    ) => specs.push({ name, rows: make(name), omit, boundary })
    add(
        "inclusive-sparse-edges",
        (n) => [10, 20, 40, 70].map((seq) => user(n, seq, `seq ${seq}`)),
        [[20, 40]],
    )
    add(
        "multiple-parts-tool-row-omitted",
        (n) => [user(n, 1, "before"), assistant(n, 2, 2), user(n, 3, "after")],
        [[2, 2]],
    )
    add(
        "tool-pair-adjacent-edge",
        (n) => [user(n, 1, "before"), assistant(n, 2, 3), user(n, 3, "after")],
        [[1, 1]],
    )
    add(
        "compaction-edge-and-kept-text",
        (n) => [
            user(n, 1, "old hidden"),
            user(n, 2, "kept before boundary"),
            checkpoint(n, 3, "SUMMARY", { keepID: id(`cs2_${n}_2`) }),
            user(n, 4, "omit at boundary plus one"),
            user(n, 5, "tail"),
        ],
        [[4, 4]],
    )
    add(
        "compaction-anchor-omitted",
        (n) => [user(n, 1, "old"), checkpoint(n, 2, "SUMMARY"), user(n, 3, "tail")],
        [[2, 2]],
    )
    for (const name of [
        "native-inside-omission",
        "native-adjacent-omission",
        "malformed-native-omitted-reexpands",
        "local-reader-skips-native",
    ]) {
        const malformed = name === "malformed-native-omitted-reexpands"
        add(
            name,
            (n) => [
                user(n, 1, malformed ? "recovered original" : "old"),
                checkpoint(
                    n,
                    2,
                    "ignored summary",
                    {},
                    malformed ? [{ role: "not-a-role", content: [] }] : native,
                ),
                user(n, 3, "omit tail"),
                user(n, 4, "shown tail"),
            ],
            [name === "native-inside-omission" || malformed ? [2, 3] : [3, 3]],
            name === "local-reader-skips-native" ? "local" : model,
        )
    }
    add(
        "foreign-native-retirement-while-omitted",
        (n) => [
            user(n, 1, "original"),
            row(2, `cs2_${n}_2`, "system", { text: "retired by native" }),
            checkpoint(n, 3, "foreign", {}, native, true),
            user(n, 4, "tail"),
        ],
        [[3, 3]],
    )
    add(
        "instruction-retirement",
        (n) => [
            row(1, `cs2_${n}_1`, "system", {
                text: "already rebaselined",
                metadata: { notice: "instructions", instructionsRebaselined: true },
            }),
            user(n, 2, "keep"),
            user(n, 3, "omit"),
        ],
        [[3, 3]],
    )
    add("all-rows-omitted", (n) => [user(n, 1, "one"), assistant(n, 2, 10)], [[0, 999]])
    add(
        "overlapping-unsorted-ranges",
        (n) => [1, 2, 3, 4, 5, 6].map((seq) => user(n, seq, `mark ${seq}`)),
        [
            [4, 5],
            [2, 3],
            [3, 4],
        ],
    )
    assert.equal(specs.length, 13)
    return specs
}

export async function generate(): Promise<Export> {
    assert.equal(process.env.ICM_TEST_XDG_ISOLATED, "1", "run with tests/xdg-isolate.mjs")
    const oracle = await loadOracle()
    const cases: Case[] = [],
        allRows: Row[] = [],
        conversions: Conversion[] = []
    const keep = (s: Scenario) => {
        cases.push(s.finish())
        allRows.push(...s.rows)
        conversions.push(...s.conversions)
    }
    for (const name of ["read", "question", "edit", "write"])
        for (const status of ["completed", "error"])
            for (const operation of ["prune", "extract-distill"]) {
                const prefix = `matrix_${name}_${status}_${operation}`
                const s = await new Scenario(prefix, oracle).start(
                    basic(
                        prefix,
                        tool("call_body", name, status, {
                            path: "secret/path",
                            questions: ["question"],
                            flag: true,
                            count: 7,
                            object: { keep: true },
                            string: "input",
                        }),
                    ),
                )
                const current = await s.basis()
                const permitted = oracle.classifyOperation(
                    current.active.get("call_body"),
                    operation,
                )
                if (permitted.kind === "supported")
                    await s.output(
                        operation === "prune"
                            ? { kind: "prune" }
                            : { kind: "extract-distill", text: "Oracle product" },
                    )
                else s.steps.push({ op: "view", expect: { records: [] } })
                await s.present()
                keep(s)
            }
    const s = await new Scenario("drop_empty", oracle).start(
        basic("drop_empty", tool("call_body", "edit"), false),
    )
    await s.output({ kind: "prune" })
    await s.present()
    keep(s)
    {
        const name = "converter_original_empty"
        const d = await new Scenario(
            name,
            oracle,
            "M1",
            "Accepted v0.26 N-1 conversion control: real v1's tagger emits a label-only assistant even when it was originally empty, not dropItem-emptied. The baseline v2 converter omits it; a real Core without N-1's bridge must go red. This row has no error; no aborted/non-abort-error oracle case is generated here. Judge request messages, not the label plan alone.",
        ).start([
            row(1, `${name}_goal`, "user", { text: "goal" }),
            row(2, `${name}_empty`, "assistant", { content: [] }),
            row(3, `${name}_after`, "user", { text: "after" }),
        ])
        await d.present()
        keep(d)
    }
    // DS §1.4: actual v1 replay, never expected-from-record-readback after undo.
    for (const number of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 14, 15]) {
        const name = `ds${String(number).padStart(2, "0")}`
        const d = await new Scenario(
            name,
            oracle,
            number === 7 ? "M2" : "M1",
            number === 10
                ? "C0 has committed revert only. Present/restart covers unchanged bytes; real Core must additionally stage then clear revert without notifying/removing records."
                : "DS table case at the row-suffix boundary; graph and expected side replayed by pinned v1.",
        ).start(compression(name))
        if (number === 8)
            await d.append(
                row(9, `${name}_midstep`, "synthetic", {
                    text: "row inserted after the author row but before its commit",
                }),
            )
        if (number === 6) await d.output({ kind: "extract-distill", text: "first distillation" })
        else if (number === 9)
            await d.output({ kind: "prune" }, 1, "call_body", { kind: "preparation" })
        else await d.exact([id(`${name}_body`)])
        if (number === 7) {
            d.cfg.tools.settings.appliedCallPlaceholders = true
            const wanted = await d.expected()
            await d.supplement([
                {
                    id: "ds7_placeholder",
                    kind: "replace",
                    field: "tool.input",
                    target: { messageID: id(`${name}_stage1`), callID: "call_stage1" },
                    value: wanted.rows.find((r: any) => r.id === id(`${name}_stage1`)).tools[0]
                        .input,
                    meta: { v: 1, kind: "applied-call" },
                },
            ])
        }
        await d.present()
        if ([2, 3, 4, 5, 6].includes(number)) {
            await d.next(2, 15)
            if (number === 5) await d.hide(1)
            else if (number === 6) await d.output({ kind: "prune" }, 2)
            else await d.exact([], id(`${name}_body`), 2, [1])
            await d.present()
        }
        if ([2, 3].includes(number)) {
            await d.next(3, 25)
            await d.exact([], id(`${name}_body`), 3, [2])
            await d.present()
        }
        if (number === 8) await d.revert(9)
        else if (number === 9) {
            await d.append(
                row(12, `${name}_future`, "assistant", {
                    content: [{ type: "text", text: "request-produced assistant" }],
                }),
            )
            await d.revert(12)
        } else if (number === 10) await d.restart()
        else
            await d.revert(
                [2, 4, 5, 6].includes(number) ? (number === 2 ? 27 : 17) : number === 3 ? 17 : 8,
            )
        await d.present()
        if ([11, 14].includes(number)) {
            await d.restart()
            await d.present()
            d.steps.push({ op: "view", expect: { state: { blob: { blockLabelHighWater: 1 } } } })
        }
        keep(d)
    }
    for (const operation of ["prune", "extract-distill"]) {
        const name = `journal_${operation}`
        const d = await new Scenario(name, oracle).start(basic(name))
        await d.output({ kind: "extract-distill", text: "initial product" })
        await d.present()
        await d.next(2)
        await d.output(
            operation === "prune"
                ? { kind: "prune" }
                : { kind: "extract-distill", text: "refined product" },
            2,
        )
        await d.present()
        await d.restart()
        await d.present()
        await d.revert(22)
        await d.present()
        keep(d)
    }
    {
        const name = "placeholders_counter_recovery",
            d = await new Scenario(
                name,
                oracle,
                "M2",
                "Quiescent v1 desired-set counter A -> B -> A and failed count -> no-op/failed -> successful same-kind count. Supplemental records are test inputs, not the unwritten M2 worker.",
            ).start(compression(name))
        await d.exact([id(`${name}_body`)])
        d.cfg.tools.settings.appliedCallPlaceholders = true
        let active: string | undefined,
            serial = 0
        const reconcile = async () => {
            const wanted = await d.expected(),
                desired = wanted.rows.find((r: any) => r.id === id(`${name}_stage1`)).tools[0].input
            const full = (d.rows[2].message as any).content[0].state.input
            if (active) await d.supplement([], [active])
            active = undefined
            if (JSON.stringify(desired) !== JSON.stringify(full)) {
                active = `counter_placeholder_${++serial}`
                await d.supplement([
                    {
                        id: active,
                        kind: "replace",
                        field: "tool.input",
                        target: { messageID: id(`${name}_stage1`), callID: "call_stage1" },
                        value: desired,
                        meta: { v: 1, kind: "applied-call" },
                    },
                ])
            }
            await d.present()
        }
        d.counter = { kind: "a1-A", count: (text: string) => text.length }
        await reconcile()
        d.counter = { kind: "a1-B", count: () => 1 }
        await reconcile()
        d.counter = { kind: "a1-A", count: (text: string) => text.length }
        await reconcile()
        d.counter = {
            kind: "a1-fallback",
            count: () => {
                throw Error("synthetic counter unavailable")
            },
        }
        await reconcile()
        await d.present()
        d.counter = { kind: "a1-fallback", count: () => 1 }
        await reconcile()
        keep(d)
    }
    {
        const name = "hidden_raw_tail",
            d = await new Scenario(
                name,
                oracle,
                "M1",
                "The raw tail's sole edit call was dropped by an earlier operator application. Preparation must bind its still-stored tail, not the last shown row.",
            ).start([
                row(0, `${name}_goal`, "user", { text: "goal" }),
                row(1, `${name}_body`, "assistant", {
                    content: [tool("call_body"), tool("call_stage1", "prune")],
                }),
                row(2, `${name}_tail`, "assistant", { content: [tool("call_tail", "edit")] }),
            ])
        // The file contains final stored call bytes at every observation, including
        // the operator-only observation before preparation applies this prune (I-3).
        await d.stageInput(1, "prune", { ids: ["msg0001-body"] })
        await d.output({ kind: "prune" }, 1, "call_tail", { kind: "operator" })
        await d.present()
        await d.output({ kind: "prune" }, 1, "call_body", { kind: "preparation" })
        await d.present()
        await d.revert(2)
        await d.present()
        keep(d)
    }
    {
        const name = "sweep_same_row",
            d = await new Scenario(name, oracle).start([
                row(1, `${name}_goal`, "user", { text: "goal" }),
                row(2, `${name}_body`, "assistant", { content: [tool("call_body")] }),
            ])
        d.steps.push({ op: "bind", id: id(`${name}_body`) })
        await d.output({ kind: "prune" }, 1, "call_body", { kind: "operator" })
        await d.present()
        keep(d)
    }
    {
        const name = "sweep_after_boundary",
            rows = basic(name)
        rows.push(
            row(12, `${name}_running`, "assistant", {
                time: { created: 12 },
                content: [tool("call_late", "read", "running")],
            }),
        )
        const d = await new Scenario(name, oracle).start(rows)
        d.steps.push({ op: "bind", id: id(`${name}_exec1`) })
        await d.reject(
            [{ id: "invalid_late", kind: "omit", intervals: [{ lo: 12, hi: 12 }] }],
            ["after-author", "not-settled"],
            { kind: "operator" },
        )
        await d.present()
        keep(d)
    }
    {
        const name = "prior_accepted_a_rejected_b",
            d = await new Scenario(name, oracle).start(basic(name))
        await d.output({ kind: "extract-distill", text: "accepted A product" })
        await d.present()
        await d.reject(
            [
                {
                    id: "rejected_b",
                    kind: "replace",
                    target: { messageID: id(`${name}_body`), callID: "call_body" },
                    field: "tool.output",
                    value: "B must never appear",
                },
            ],
            ["stale-base"],
            d.author(),
            { base: 0 },
        )
        await d.present()
        await d.restart()
        await d.present()
        keep(d)
    }
    for (const name of [
        "carrier_before_keep_goal",
        "carrier_checkpoint_order",
        "carrier_after_checkpoint",
    ]) {
        const rows = compression(name)
        if (name === "carrier_before_keep_goal")
            rows[0] = row(1, `${name}_goal`, "user", {
                text: "Goal g1",
                metadata: { source: "goal", goalID: "g1" },
            })
        else
            rows.push(
                row(0, `${name}_checkpoint`, "compaction", {
                    status: "completed",
                    reason: "manual",
                    summary: "Native compaction summary",
                }),
            )
        const d = await new Scenario(
            name,
            oracle,
            "M1",
            name === "carrier_checkpoint_order"
                ? "Preserved-summary order only (v1 probe S7): carrier at Uc comes before Uc/As. The combined-row mapping does NOT establish default v1 summary compressibility; that confirmed ICM-side divergence is reported separately, not waived by this fixture."
                : "Carrier placement before its range anchor; next-row anchor is after the preserved native summary.",
        ).start(rows.sort((a, b) => a.seq - b.seq))
        const anchor =
            name === "carrier_checkpoint_order" ? id(`${name}_checkpoint`) : id(`${name}_goal`)
        await d.exact([id(`${name}_body`)], anchor, 1, [], [anchor])
        await d.present()
        keep(d)
    }
    for (const kind of [
        "system",
        "user",
        "synthetic",
        "skill",
        "shell",
        "location-switched",
        "assistant",
        "compaction",
        "agent-switched",
        "model-switched",
        "idle",
    ]) {
        const name = `row_${kind}`,
            rows = basic(name)
        const sample: any =
            kind === "system" || kind === "synthetic" || kind === "user"
                ? { text: `source ${kind} <icm-id>msg10000</icm-id>` }
                : kind === "skill"
                  ? { skill: "skill_fixture", name: "fixture", text: "skill source" }
                  : kind === "shell"
                    ? {
                          shellID: "sh_row",
                          command: "echo hi",
                          status: "exited",
                          exit: 0,
                          metadata: { background: true },
                          output: { output: "hi", cursor: 2, size: 2, truncated: false },
                          time: { created: 3, completed: 4 },
                      }
                    : kind === "location-switched"
                      ? { location: { directory: "C:/fixture" } }
                      : kind === "compaction"
                        ? {
                              status: "completed",
                              reason: "manual",
                              summary: "summary <icm-id>msg10000</icm-id>",
                          }
                        : kind === "agent-switched"
                          ? { agent: "build" }
                          : kind === "model-switched"
                            ? { model: { providerID: "test", id: "model" } }
                            : kind === "idle"
                              ? { outcome: "succeeded" }
                              : {
                                    content: [
                                        { type: "reasoning", text: "reason <icm-id>b1</icm-id>" },
                                        { type: "text", text: "text <icm-id>msg0000</icm-id>" },
                                    ],
                                }
        const extra = row(3, `${name}_sample`, kind, sample)
        const d = await new Scenario(name, oracle).start(rows)
        await d.output({ kind: "prune" })
        await d.append(extra)
        await d.present()
        keep(d)
    }
    // CS2's source scenarios, ported at the record boundary. Structural checkpoints are
    // keep-only under the approved API, even when the old selector spike omitted them.
    for (const spec of cs2Rows()) {
        const name = `cs2_${spec.name}`
        const tail = compression(name)
            .filter((r) => r.seq >= 5)
            .map((r, n) => ({ ...r, seq: 1000 + n }))
        const d = await new Scenario(
            name,
            oracle,
            "M1",
            `CS2 e288a29e port: ${spec.name}. Added management author rows; keep-only source checkpoints remain. Original loader/native/kept-text assertions remain external. ${["compaction-anchor-omitted", "foreign-native-retirement-while-omitted"].includes(spec.name) ? "DEGENERATE SUBJECT: zero omission records because the checkpoint is keep-only; this does NOT cover the original named CS2 assertion." : spec.name === "overlapping-unsorted-ranges" ? "ICM normalizes these ranges to [2,5] before Core; this does NOT exercise Core's own overlap/unsorted handling." : "Presented-row coverage only, not original CS2 converter/loader acceptance."}`,
        ).start([...spec.rows, ...tail])
        const targets = spec.rows
            .filter((r) => spec.omit.some(([lo, hi]) => r.seq >= lo && r.seq <= hi))
            .map((r) => r.message.id)
        await d.floor(targets)
        await d.present(spec.boundary)
        keep(d)
    }
    for (const layout of ["text-file-text", "file-text", "file-only"]) {
        const name = `attachments_${layout}`,
            call = tool("call_body")
        const file = {
            type: "file",
            uri: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMuoAAAAASUVORK5CYII=",
            mime: "image/png",
            name: "pixel.png",
        }
        call.state.content =
            layout === "text-file-text"
                ? [{ type: "text", text: "first" }, file, { type: "text", text: "second" }]
                : layout === "file-text"
                  ? [file, { type: "text", text: "last" }]
                  : [file]
        const d = await new Scenario(name, oracle).start(basic(name, call))
        await d.output({ kind: "extract-distill", text: "distilled with file retained" })
        await d.present()
        keep(d)
    }
    for (const hosted of ["only", "last", "last-after-running"]) {
        const name = `label_hosted_${hosted}`,
            call = { ...tool("hosted", "search"), executed: true }
        const rows = basic(name)
        rows[1] = row(2, `${name}_body`, "assistant", {
            content:
                hosted === "only"
                    ? [call]
                    : [
                          tool("call_body", "read", hosted === "last" ? "completed" : "running"),
                          call,
                      ],
        })
        const d = await new Scenario(name, oracle).start(rows)
        await d.change(() => {})
        await d.present()
        keep(d)
    }
    for (const emit of [true, false]) {
        const name = `strip_${emit ? "labels" : "deny"}`,
            rows = basic(name)
        rows[0] = row(1, `${name}_goal`, "user", {
            text: "before\n<icm-id>msg10000</icm-id>inline<icm-id>b1</icm-id>bad<icm-id>msg12</icm-id>",
            skills: [
                { id: "skill_fixture", name: "fixture", text: "inline skill <icm-id>b7</icm-id>" },
            ],
        })
        rows[1] = row(2, `${name}_body`, "assistant", {
            content: [
                { type: "reasoning", text: "reason <icm-id>b1</icm-id>" },
                {
                    type: "text",
                    text: "answer <icm-id>msg0000</icm-id>",
                    native: { signature: "proof" },
                },
                tool(
                    "call_body",
                    "read",
                    "completed",
                    { echo: "<icm-id>msg10000</icm-id>" },
                    "output <icm-id>b9</icm-id>",
                ),
            ],
        })
        const d = await new Scenario(name, oracle).start(rows)
        await d.change(() => {})
        if (!emit) {
            d.cfg.tools.compress.permission = "deny"
            await d.supplement([], [], { ...template, emit: false })
        }
        await d.present()
        keep(d)
    }
    {
        const name = "freshness_append_and_hold_expiry",
            d = await new Scenario(
                name,
                oracle,
                "M1",
                "Native rows arrive in one phase with no ICM commit between observations. Core steps express append and byte stability. Eligibility/hold-age comparison is the in-tree M1b test; C0 has no ICM eligibility op.",
            ).start(basic(name))
        await d.output({ kind: "extract-distill", text: "stable prior product" })
        await d.present()
        for (let step = 0; step < 5; step++) {
            await d.append(
                row(20 + step, `${name}_${step}`, "assistant", {
                    content: [tool(`call_fresh_${step}`)],
                }),
            )
            await d.present()
        }
        keep(d)
    }
    for (const status of ["running", "completed"]) {
        const name = `freshness_terminal_${status}`,
            rows = basic(name)
        rows.push(
            row(12, `${name}_result`, "assistant", {
                content: [tool("call_terminal", "read", status)],
            }),
        )
        const d = await new Scenario(
            name,
            oracle,
            "M1",
            "Two native snapshots of the terminal transition. C0 has no item-update op; real Core must update this item on the SAME session/phase without an ICM commit; the in-tree M1b freshness test covers that observer.",
        ).start(rows)
        await d.output({ kind: "prune" })
        await d.present()
        keep(d)
    }
    for (const variant of ["visible", "hidden", "owner-retired", "consuming"]) {
        const name = `kept_cut_${variant}`
        if (variant === "owner-retired") {
            // Director's hold: preserve the old packet, do NOT regenerate this
            // raw retirement through the defective reader or call it v1 evidence.
            const pin = "98c58f75669c538dd10d60fb26354d878c4282fe"
            const held: Export = JSON.parse(
                execFileSync("git", ["-C", SOURCE, "show", `${pin}:tests/fixtures/icm3-a1.json`], {
                    maxBuffer: 16 * 1024 * 1024,
                }).toString(),
            )
            const pending = held.cases.find((c) => c.name === name)
            assert.ok(pending, "the held owner-retired packet must exist at its pin")
            const rows = held.rows.filter((r) => r.message.id.startsWith(id(`${name}_`)))
            const ids = new Set(rows.map((r) => r.message.id))
            assert.ok(pending.rows.every((value) => ids.has(value)))
            assert.ok(pending.steps.filter((s) => s.op === "append").every((s) => ids.has(s.id)))
            pending.note =
                "raw retirement; no v1 operation; expectation pending M1f's corrected mapping. Inputs, steps and expectations are frozen at 98c58f75669c538dd10d60fb26354d878c4282fe; this case reruns neither the compiler nor the oracle. Its historical kept expectation used the defective ICM reader and is NOT independent v1 evidence or a qualified acceptance oracle. After the authorized M1f merge, derive v1's equivalent floor state: the content stays omitted. Actual kept-start/cut proof remains with real Core."
            cases.push(pending)
            allRows.push(...rows.map((r) => ({ seq: r.seq, message: decodeRow(r.message) })))
            continue
        }
        const d = await new Scenario(
            name,
            oracle,
            "M1",
            "Joint D26: fixture steps show the record-aware kept population. On real Core, additionally assert keepID is moved until all later hidden unit members still apply, and that cut names the first actually presented text message; the fake has no real withRecentText/cut builder.",
        ).start(compression(name))
        await d.exact([id(`${name}_body`)])
        if (variant === "hidden") {
            await d.next(2, 15)
            await d.hide(1)
        }
        if (variant === "consuming") {
            await d.next(2, 15)
            await d.exact([], id(`${name}_goal`), 2, [1])
        }
        await d.append(
            row(20, `${name}_checkpoint`, "compaction", {
                status: "completed",
                reason: "manual",
                summary: "summary",
                metadata: { keepID: id(`${name}_body`) },
            }),
        )
        await d.present("latest", { lo: 2, hi: 19 })
        await d.present("latest")
        keep(d)
    }
    {
        const name = "lineage_revert_tail",
            original = fixtureRows(),
            rows = [
                ...["msg_summary", "msg_between", "msg_native"].map((name) => {
                    const source = original.find((r) => r.message.id === name)!
                    return {
                        seq: source.seq,
                        message: decodeRow(Schema.encodeSync(SessionMessage.Info)(source.message)),
                    }
                }),
                row(93, `${name}_anchor`, "synthetic", { text: "P anchor" }),
                row(94, `${name}_body`, "assistant", {
                    content: [tool("call_body"), tool("call_hold")],
                }),
                row(98, `${name}_payload`, "synthetic", { text: "P payload" }),
                row(99, `${name}_goal`, "user", { text: "Consolidate the held parent." }),
                row(100, `${name}_stage1`, "assistant", {
                    content: [tool("call_stage1", "compress")],
                }),
                row(110, `${name}_exec1`, "assistant", {
                    content: [tool("call_exec1", "execute-management")],
                }),
            ]
        const d = await new Scenario(
            name,
            oracle,
            "M1",
            "ISC13725 geometry with ICM-compiled P/U: original C0 checkpoints40/90, P anchor93, U anchor60, induced call_body on held parent94. Model a sees native90; b falls back40. The full revert-at130, restart, view and both-model tail is exported, not truncated. Also run C0's exact consumed-unit-lineage-p-u-model-switch-and-revert fixture whole on real Core.",
        ).start(rows.sort((a, b) => a.seq - b.seq))
        await d.exact(
            [id(`${name}_anchor`), id(`${name}_payload`)],
            id(`${name}_anchor`),
            1,
            [],
            [id(`${name}_body`)],
            ["call_body"],
        )
        await d.present({ providerID: "test", id: "a" } as Boundary)
        await d.present({ providerID: "test", id: "b" } as Boundary)
        await d.append(
            row(115, `${name}_goal2`, "user", { text: "Now consume P from the earlier boundary." }),
        )
        await d.next(2, 120, 130)
        await d.exact(["msg_between"], "msg_between", 2, [1])
        await d.present({ providerID: "test", id: "a" } as Boundary)
        await d.present({ providerID: "test", id: "b" } as Boundary)
        await d.revert(130)
        await d.restart()
        d.steps.push({
            op: "view",
            expect: {
                records: [
                    { id: `a1_${name}_1` },
                    { id: d.carriers.get(1)! },
                    { kind: "replace", masked: false },
                ],
            },
        })
        await d.present({ providerID: "test", id: "a" } as Boundary)
        await d.present({ providerID: "test", id: "b" } as Boundary)
        keep(d)
    }
    for (const operation of ["prune", "extract-distill"]) {
        const name = `shell_${operation}`,
            rows = basic(name),
            shellID = `sh_${operation}`
        rows.splice(
            1,
            1,
            row(2, `${name}_start`, "shell", {
                shellID,
                command: "echo hi",
                status: "exited",
                exit: 0,
                metadata: { background: true },
                output: { output: "shell raw", cursor: 9, size: 9, truncated: false },
                time: { created: 2, completed: 3 },
            }),
            row(3, `${name}_body`, "synthetic", {
                text: `The following shell command was executed by the user:\n<shell id="${shellID}" state="completed" command="echo hi">\nshell raw\n</shell>`,
                metadata: { source: "shell", shellID, state: "completed" },
            }),
        )
        const d = await new Scenario(
            name,
            oracle,
            "M2",
            "M1b body compiler is exercised; operational ! shell adapter acceptance belongs to M2. Prefix/tag/command stay byte-identical.",
        ).start(rows)
        const b = await d.basis(),
            span = b.basis.mapped.shells.get(id(`${name}_body`))!
        assert.ok(span)
        await d.output(
            operation === "prune"
                ? { kind: "prune" }
                : { kind: "extract-distill", text: "shell product" },
            1,
            span.callID,
        )
        await d.present()
        keep(d)
    }
    for (const tier of ["rerun-safe", "caution", "storage-only"]) {
        const name = tier === "rerun-safe" ? "ds13_withholding" : `withholding_${tier}`,
            d = await new Scenario(
                name,
                oracle,
                "M2",
                "Expected notice and actual reapplication come from v1 overflow-protection. M1 compiler emits no withholding; the supplemental recoverable record is v1-derived test input for M2, not implementation evidence.",
            ).start(basic(name))
        await d.change(() => {})
        const entry = {
            tier,
            tool: "read",
            estimatedTokens: 1234,
            parentMessageId: id(`${name}_body`),
            originalOutput: "raw",
            withheldAt: 10,
        }
        d.withheld.set("call_body", entry)
        await d.supplement([
            {
                id: `floor_${tier}`,
                kind: "replace",
                target: { messageID: id(`${name}_body`), callID: "call_body" },
                field: "tool.output",
                value: oracle.buildOverflowReplacementNotice("call_body", entry),
                recoverable: true,
                meta: { v: 1, kind: "withholding", tier, estimatedTokens: 1234 },
            },
        ])
        await d.present()
        await d.restart()
        await d.present()
        await d.revert(8)
        await d.present()
        keep(d)
    }
    {
        const name = "placeholders_reconcile",
            d = await new Scenario(
                name,
                oracle,
                "M2",
                "Quiescent desired inputs are from actual v1 CP-077 rendering. M1 compiler emits the compress records; supplemental tool.input records stand in for the M2 reconciler and are NOT M1 acceptance.",
            ).start(compression(name))
        await d.exact([id(`${name}_body`)])
        d.cfg.tools.settings.appliedCallPlaceholders = true
        const wanted = await d.expected(),
            stage = wanted.rows.find((r: any) => r.id === id(`${name}_stage1`)).tools[0].input
        assert.notDeepEqual(
            stage,
            (d.rows[2].message as any).content[0].state.input,
            "CP077 fixture must actually shorten",
        )
        await d.supplement([
            {
                id: "placeholder",
                kind: "replace",
                field: "tool.input",
                target: { messageID: id(`${name}_stage1`), callID: "call_stage1" },
                value: stage,
                meta: { v: 1, kind: "applied-call" },
            },
        ])
        await d.present()
        d.cfg.tools.settings.appliedCallPlaceholders = false
        await d.supplement([], ["placeholder"])
        await d.present()
        d.cfg.tools.settings.appliedCallPlaceholders = true
        await d.supplement([
            {
                id: "placeholder_again",
                kind: "replace",
                field: "tool.input",
                target: { messageID: id(`${name}_stage1`), callID: "call_stage1" },
                value: stage,
                meta: { v: 1, kind: "applied-call" },
            },
        ])
        await d.present()
        await d.next(2, 15)
        await d.hide(1)
        await d.present() // D5: hiding the product does not restore its historical authoring call.
        keep(d)
    }
    {
        const name = "placeholders_extract_distill",
            d = await new Scenario(
                name,
                oracle,
                "M2",
                "Actual v1-composed distill products contain the matching author-call distillation. Both the masked predecessor and its successor remain D5-applied; compare quiescent desired inputs, then feature-off restoration. Supplemental records model M2 writes only.",
            ).start(basic(name))
        d.cfg.tools.settings.appliedCallPlaceholders = true
        let live: string[] = []
        for (const number of [1, 2]) {
            if (number === 2) await d.next(2, 15)
            await d.output(
                {
                    kind: "extract-distill",
                    text:
                        `Distillation ${number}: ` + "Detailed source-derived result. ".repeat(80),
                },
                number,
            )
            const desired = await d.expected()
            if (live.length) await d.supplement([], live)
            const records = Array.from({ length: number }, (_, index) => {
                const n = index + 1,
                    messageID = id(`${name}_stage${n}`),
                    input = desired.rows.find((r: any) => r.id === messageID).tools[0].input
                const source = (d.rows.find((r) => r.message.id === messageID)!.message as any)
                    .content[0].state.input
                assert.notDeepEqual(input, source, "actual v1 distill placeholder must trigger")
                return {
                    id: `distill_placeholder_${number}_${n}`,
                    kind: "replace",
                    field: "tool.input",
                    target: { messageID, callID: `call_stage${n}` },
                    value: input,
                    meta: { v: 1, kind: "applied-call" },
                } as ContextRecord
            })
            live = records.map((r) => r.id)
            await d.supplement(records)
            await d.present()
        }
        d.cfg.tools.settings.appliedCallPlaceholders = false
        await d.supplement([], live)
        await d.present()
        keep(d)
    }
    // Imported native rows plus two historical applications: compiler format, not the M3 extractor.
    {
        const name = "imported_two_applications",
            source = await new Scenario(`${name}_source`, oracle).start(compression(name))
        await source.exact([id(`${name}_body`)])
        await source.next(2, 15)
        await source.exact([], id(`${name}_body`), 2, [1])
        const d = await new Scenario(
            name,
            oracle,
            "M3",
            "Synthetic imported record packet, compiled from the same source graph. Revert between import groups restores only the first application. It does not validate the sidecar extractor, importer preflight or old-version sidecar decoding.",
        ).start(source.rows, false)
        await d.change(
            (f) => {
                Object.assign(f, { graph: structuredClone(source.graph) })
                ;(f.state as any).blockLabelHighWater = 2
            },
            1,
            { kind: "import", anchor: source.rows.at(-1)!.message.id },
        )
        await d.present()
        await d.revert(17)
        await d.restart()
        await d.present()
        keep(d)
    }
    {
        const name = "ds12_imported_legacy",
            d = await new Scenario(
                name,
                oracle,
                "M3",
                "v1 legacy summary has no own omissions; the legacy floor is separate own-row singletons. This source graph is run through the M1b compiler, not the unfinished converter.",
            ).start(compression(name), false)
        await d.change(
            (f) => {
                const legacy: any = {
                    kind: "legacy-compress",
                    createdBlockId: 1,
                    anchorMessageId: id(`${name}_body`),
                    storedSummary: "Legacy summary\n<icm-id>b1</icm-id>",
                    consumedBlocks: [],
                    commit: { kind: "legacy-unanchored" },
                    originProof: {
                        kind: "legacy-migration",
                        originMigrationFingerprint: computeOriginMigrationFingerprint({
                            legacyBlockId: 1,
                            anchorMessageId: id(`${name}_body`),
                            storedSummary: "Legacy summary\n<icm-id>b1</icm-id>",
                            legacyFloorEvidence: [],
                        }),
                    },
                    forkLineage: [],
                    recordIntegrityFingerprint: "",
                }
                legacy.recordIntegrityFingerprint = recomputeRecordIntegrity(legacy)
                f.graph.records.push(legacy)
                f.graph.legacyCompressedMessageIds = [id(`${name}_body`)]
                f.graph.nextCompressBlockId = 2
            },
            1,
            { kind: "import", anchor: id(`${name}_exec1`) },
        )
        await d.present()
        await d.revert(5)
        await d.present()
        keep(d)
    }
    for (const mode of ["restart", "fork", "refuse"]) {
        const name = `byte_equality_${mode}`,
            d = await new Scenario(
                name,
                oracle,
                "M1",
                mode === "refuse"
                    ? "M1 commit/presentation observations only. The refuse preRender passage was split into byte_equality_refuse_runner (M2); these bytes do not prove runner notice-policy passage."
                    : "",
            ).start(compression(name))
        await d.exact([id(`${name}_body`)])
        await d.present()
        if (mode === "fork") await d.fork()
        if (mode === "restart") await d.restart()
        await d.present()
        keep(d)
        if (mode === "refuse") {
            const notices = { requestOnly: "refuse", source: "user" }
            cases.push({
                name: "byte_equality_refuse_runner",
                slice: "M2",
                rows: [...cases.at(-1)!.rows],
                steps: [{ op: "preRender", notices, expect: notices }],
                note: "M2-only serving-request refuse-policy passage, split from byte_equality_refuse step 2 after preliminary real-Core A1. Reuses its raw rows, with no management commit in this isolated policy probe. Not M1 acceptance or proof of refuse-byte equality through the completed M2 runner.",
            })
        }
    }
    for (const operation of ["prune", "extract-distill"]) {
        const name = `region_${operation}`,
            child = `ses_native_${operation}`,
            head = `<subagent sessionID="${child}" state="completed" description="native work">\n`,
            tail = "\n</subagent>",
            body = "native callback body"
        const rows = basic(name),
            launch = tool("call_native", "subagent")
        launch.state.metadata = {
            status: "running",
            sessionID: child,
            notificationID: id(`${name}_callback`),
        }
        rows.push(
            row(3, `${name}_launch`, "assistant", { content: [launch] }),
            row(4, `${name}_callback`, "synthetic", {
                text: head + body + tail,
                description: "native work",
                metadata: { source: "subagent", childID: child, state: "completed" },
            }),
        )
        const d = await new Scenario(
            name,
            oracle,
            "M1",
            "Native envelope is mapped to v1's real positively-classified task envelope for the oracle; v1 writes the body and the inverse mapping restores the native envelope unchanged.",
        ).start(rows.sort((a, b) => a.seq - b.seq))
        d.nativeRegion = {
            messageID: id(`${name}_callback`),
            launch: "call_native",
            child,
            body,
            head,
            tail,
        }
        const regionRef = "msg0003-task_result"
        await d.stageInput(
            1,
            operation === "prune" ? "prune" : "extract-distill",
            operation === "prune"
                ? { ids: [regionRef] }
                : { targets: [{ id: regionRef, distillation: "callback product" }] },
        )
        await d.change((f, b, author) => {
            const target = {
                kind: "async-task-return-region",
                parentMessageId: id(`${name}_callback`),
                partId: `${id(`${name}_callback`)}#0`,
                region: "task_result",
            }
            f.regions[oracle.asyncRegionKey(target)] = [
                {
                    representation:
                        operation === "prune"
                            ? { kind: "prune" }
                            : {
                                  kind: "extract-distill",
                                  text: oracle.buildReplacementText(undefined, "callback product"),
                              },
                    commit: d.boundary(author),
                    authoredKey: d.stage(b),
                    source: operation as "prune" | "extract-distill",
                },
            ]
        })
        await d.present()
        keep(d)
    }
    const converted = convertWithV2(conversions.map(({ step, ...request }) => request))
    conversions.forEach((request, index) => {
        request.step.expect.converted = converted[index]
    })
    return {
        source: {
            commit: BASE,
            note: [
                `ICM A1; v1=${V1}; C0=${C0}; v2 converter=${V2}.`,
                "Generated rows/labels execute archived v1 applyManagement/stripHallucinations/insertMessageIdContext and real v1 product composers, but their input mapping and source state still depend on worktree ICM. This is conditional rendering, NOT the independent v1 oracle required by the director's expected-side rule; report §9 lists each affected case.",
                "convert expectations run v2's own converter, not v1's host converter, over those rows; v1 labels are lowered by source and kept text uses v2's real formatter over v1-derived kept populations.",
                "CONVERT CONTRACT: role; optional message.id; content parts contain type, text when a string, toolCallId=part.id for tool-call/result, and output=part.result for tool-result.",
                "Excludes tool input/name, message metadata, and part-level providerExecuted/providerMetadata/media fields; output retains the complete tool result, including nested stored file items. present still compares stored inputs.",
                "Model is the boundary object or {providerID:test,id:model}. C0 match compares exact arrays and expected keys only.",
                "Every planned label must be placed exactly once except a terminal empty-assistant placeholder suffix, omitted under the director-accepted Core host guard (ISC14184). Present labels and ordinals are unchanged; a following user/tail retains the placeholder. V1 used CP-042's terminal-user backstop instead. Future error/refusal, resumed-recovery or only-empty-text/reasoning trailing forms are refused until their mapping is qualified; none is generated here.",
                "Explicit-population presents are consistency probes and have no convert step.",
                "CONFIG: stepProtection=0; appliedCallPlaceholders=false for M1 (v1 default is true), explicitly enabled in M2 placeholder cases.",
                "All regenerated presentation inputs share M1b mapRows/config/source-graph helpers with the compiler. Boundary/kept projections additionally replace oracle graph/regions/evidence with readPolicyView output; native selection uses C0, not v1 native-window logic. These expected-side dependencies require replacement before independent-v1 acceptance; ICM may produce commit steps only.",
                "kept_cut_owner-retired is held unchanged from export 98c58f75, except its pending note: raw retirement; no v1 operation; expectation pending M1f's corrected mapping. It is neither regenerated nor qualified as v1 evidence. byte_equality_refuse_runner is an M2-only notice-policy contract probe, not a v1 presentation golden.",
                "C0 v0.26 includes label-only turns and skill-text stripping; skills are included in present expectations.",
                "The four raw native-compaction cases await the director's M1f merge gate: R-68 declares marker-start a known host-representation difference, not a failure; the other three are exact.",
                "Record IDs are deterministically renamed opaque handles. Only convert steps are skipped by the fake; their other M1 steps still run.",
                "M2/M3 are external, never M1 acceptance. Generated by tests/instruments/icm3-a1-export.ts.",
            ].join(" "),
        },
        template,
        rows: allRows.map((r) => ({
            seq: r.seq,
            message: Schema.encodeSync(SessionMessage.Info)(r.message),
        })),
        cases,
    }
}

async function main() {
    if (process.argv.includes("--converter-probe")) return converterProbe()
    const data = await generate()
    mkdirSync(dirname(OUTPUT), { recursive: true })
    const bytes = JSON.stringify(data, null, 2) + "\n"
    if (process.argv.includes("--check"))
        assert.equal(readFileSync(OUTPUT, "utf8"), bytes, "generated export drift")
    else writeFileSync(OUTPUT, bytes)
    const result = await fakeRun(data)
    console.log(
        JSON.stringify(
            {
                path: OUTPUT,
                sha256: sha(bytes),
                slices: Object.fromEntries(
                    [...new Set(data.cases.map((c) => c.slice))].map((slice) => [
                        slice,
                        data.cases.filter((c) => c.slice === slice).length,
                    ]),
                ),
                fake: result,
            },
            null,
            2,
        ),
    )
    if (result.failures.length) process.exitCode = 1
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()

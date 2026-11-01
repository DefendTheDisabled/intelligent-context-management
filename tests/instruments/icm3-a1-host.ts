// Author: Assistant-Flash 2026-11-01T00:28-05:00
// CP-ctx-074 S-71. Pure host converter instrument; imports only Node builtins.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"

export const V2_PIN = "56e72bb8c8"
export const V2 = V2_PIN
export const HOST = "C:/ai-work/DTD/opencode-pr/opencode_main"
export const CONVERTER = "C:/Users/Sean/AppData/Local/Temp/opencode/icm3-a1-converter"
export const BUN = "C:/ai-work/testing/runtime/bun-1.4.2/bun.exe"
export const sha = (value: Buffer | string) => createHash("sha256").update(value).digest("hex")

export type ConversionJob = {
    name: string
    rows: any[]
    labels: any[]
    model: { providerID: string; id: string }
    kept: Record<string, any[]>
}

export type Conversion = ConversionJob & {
    step?: Record<string, any> & { op: string }
}

/** An independent scratch install; none of the archived host source is patched. */
export function converterSetup() {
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
export function convertWithV2(jobs: ConversionJob[], prepared = converterSetup()): any[][] {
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
            // Caller supplies independent v1 or clearly contract-only C0 projections.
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

export function converterProbe() {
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

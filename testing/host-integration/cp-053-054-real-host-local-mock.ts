// CP-ctx-053/054 bounded compiled-ICM / real-host local mock.
// Adapted by: Partner-GPT 2026-09-07T09:55-05:00 — Phase 4 pinned integration validation.
//
// This runner deliberately has no static host, ICM, or third-party imports. The parent creates a
// fresh retained root beneath the preapproved Temp\opencode directory, starts one allowlisted child
// process with all four XDG roots already bound, and the child installs its egress/package traps
// before dynamically importing OpenCode or ICM. The real OpenCode processor/provider/plugin/tool
// layers load the actual compiled ICM `dist/index.js`; no ICM source factory or hand-seeded ICM
// session state participates.
//
// Invocation (PowerShell, from any directory):
//   & $env:BUN_EXE run <this-file> --host-package-root <opencode packages/opencode> \
//       --bridge-in-process-session-client
//
// The named bridge is a property of this in-process TestInstance topology: PluginInput's SDK
// client otherwise reaches Server.Default/AppRuntime, while the exercised processor/session live
// in the explicitly composed test layer. The bridge supplies that exact layer's Session.messages
// result to the compiled plugin; it does not replace any ICM accounting, queue, or tool logic and
// it does not validate the production PluginInput-client/AppRuntime retrieval boundary.

// The run root is retained intentionally. This file never recursively removes it.

const CHILD_FLAG = "--cp053-054-child"
const EXPECTED_PRODUCT_COMMIT = "e0fbd5701ee7b2cd26f80221fffcdb27daad6701"
const EXPECTED_PRODUCT_TREE = "39116807a01be3803572d0613b50f4d42ebea913"
const EXPECTED_HOST_HEAD = "ad0cbb234a1834c16a5ba31ad7d2e0be0a187e14"
const HOST_ENABLER = "8049c2774efd544d92d45934ca2b529f07f3360e"
const EXPECTED_DIST_INDEX_SHA256 =
    "f4ff6455fb4cefdcd4f363d3d535d60086a01ba4d19cfbba14f13958a3c52b54"
const EXPECTED_WASM_SHA256 = "72804be70583b5951885fc7e0b70722974051ecb95550dd2eccde14b5ce8937a"
const EXPECTED_WASM_BYTES = 543_926
const MODEL_ALIAS = "opus-5-cp053-local-mock"
const API_MODEL_ID = "claude-opus-5"
const PROVIDER_ID = "anthropic"

function argument(name: string): string | undefined {
    const index = process.argv.indexOf(name)
    return index === -1 ? undefined : process.argv[index + 1]
}

function requiredEnv(name: string): string {
    const value = process.env[name]
    if (!value) throw new Error(`${name} is required`)
    return value
}

function normalizePath(value: string): string {
    return value.replaceAll("\\", "/").replace(/\/+/g, "/").replace(/\/$/, "").toLowerCase()
}

async function runParent(): Promise<void> {
    if (!process.versions.bun) {
        throw new Error("Run CP-ctx-053 host validation with Bun, not Node")
    }

    const [{ spawnSync }, crypto, fs, path, url] = await Promise.all([
        import("node:child_process"),
        import("node:crypto"),
        import("node:fs/promises"),
        import("node:path"),
        import("node:url"),
    ])
    const scriptPath = url.fileURLToPath(import.meta.url)
    const bridgeInProcessSessionClient = process.argv.includes("--bridge-in-process-session-client")
    const icmRoot = path.resolve(path.dirname(scriptPath), "..", "..")
    const hostPackageRoot = path.resolve(
        argument("--host-package-root") ?? process.env.OPENCODE_PACKAGE_ROOT ?? "",
    )
    if (!hostPackageRoot || hostPackageRoot === path.parse(hostPackageRoot).root) {
        throw new Error("--host-package-root must name the real OpenCode packages/opencode root")
    }
    const hostRoot = path.resolve(hostPackageRoot, "..", "..")

    const tempParent = path.resolve(
        argument("--temp-parent") ??
            process.env.CP053_TEMP_PARENT ??
            path.join(process.env.LOCALAPPDATA ?? "", "Temp", "opencode"),
    )
    const tempParentStat = await fs.stat(tempParent)
    if (!tempParentStat.isDirectory()) {
        throw new Error(`CP053 temp parent is not a directory: ${tempParent}`)
    }
    const realTempParent = await fs.realpath(tempParent)
    if (normalizePath(realTempParent) !== normalizePath(tempParent)) {
        throw new Error(
            `CP053 temp parent must be the direct preapproved directory, not a redirect: ${tempParent} -> ${realTempParent}`,
        )
    }

    const git = (cwd: string, args: string[], allowFailure = false): string => {
        const result = spawnSync("git", args, {
            cwd,
            encoding: "utf8",
            windowsHide: true,
        })
        if (result.error) throw result.error
        if (!allowFailure && result.status !== 0) {
            throw new Error(
                `git ${args.join(" ")} failed in ${cwd} (${result.status})\n${result.stderr}`,
            )
        }
        return String(result.stdout ?? "").trim()
    }

    const icmHead = git(icmRoot, ["rev-parse", "HEAD"])
    const productTree = git(icmRoot, ["rev-parse", `${EXPECTED_PRODUCT_COMMIT}^{tree}`])
    if (productTree !== EXPECTED_PRODUCT_TREE) {
        throw new Error(
            `Pinned product commit/tree pair is inconsistent: expected ${EXPECTED_PRODUCT_TREE}, got ${productTree}`,
        )
    }
    const productAncestor = spawnSync(
        "git",
        ["merge-base", "--is-ancestor", EXPECTED_PRODUCT_COMMIT, "HEAD"],
        { cwd: icmRoot, windowsHide: true },
    )
    if (productAncestor.status !== 0) {
        throw new Error(`${EXPECTED_PRODUCT_COMMIT} is not an ancestor of ICM ${icmHead}`)
    }
    const staged = git(icmRoot, ["diff", "--cached", "--name-only", "--"])
    if (staged) throw new Error(`ICM index is not empty:\n${staged}`)

    const runnerRelative = "testing/host-integration/cp-053-054-real-host-local-mock.ts"
    const productTreeDelta = git(icmRoot, [
        "diff",
        "--name-only",
        EXPECTED_PRODUCT_COMMIT,
        "--",
        ".",
        `:(exclude)${runnerRelative}`,
    ])
        .split(/\r?\n/)
        .filter(Boolean)
    if (productTreeDelta.length !== 0) {
        throw new Error(
            `ICM working tree differs from the pinned product outside the runner: ${JSON.stringify(productTreeDelta)}`,
        )
    }
    const allUntracked = git(icmRoot, ["ls-files", "--others", "--exclude-standard", "--"])
        .split(/\r?\n/)
        .filter(Boolean)
    const productUntracked = allUntracked.filter((entry) => entry !== runnerRelative)
    if (productUntracked.length !== 0) {
        throw new Error(
            `Unexpected product-untracked files outside the exact runner: ${JSON.stringify(productUntracked)}`,
        )
    }

    // Calibrate the pathspec selector itself: it must remove exactly one known-present witness.
    const controlBase = git(icmRoot, ["rev-parse", "HEAD~1"])
    const controlPaths = git(icmRoot, ["diff", "--name-only", `${controlBase}..HEAD`, "--", "."])
        .split(/\r?\n/)
        .filter(Boolean)
    if (controlPaths.length === 0) throw new Error("Tree-selector positive control is empty")
    const controlExcluded = controlPaths[0]
    const filteredControl = git(icmRoot, [
        "diff",
        "--name-only",
        `${controlBase}..HEAD`,
        "--",
        ".",
        `:(exclude)${controlExcluded}`,
    ])
        .split(/\r?\n/)
        .filter(Boolean)
    if (
        filteredControl.includes(controlExcluded) ||
        filteredControl.length !== controlPaths.length - 1
    ) {
        throw new Error("Tree-selector negative control failed to exclude its known witness")
    }

    const hostHead = git(hostRoot, ["rev-parse", "HEAD"])
    if (hostHead !== EXPECTED_HOST_HEAD) {
        throw new Error(`Host HEAD drifted: expected ${EXPECTED_HOST_HEAD}, got ${hostHead}`)
    }
    if (git(hostRoot, ["status", "--short", "--"])) {
        throw new Error("Host worktree is not clean")
    }
    const ancestor = spawnSync("git", ["merge-base", "--is-ancestor", HOST_ENABLER, "HEAD"], {
        cwd: hostRoot,
        windowsHide: true,
    })
    if (ancestor.status !== 0) {
        throw new Error(`${HOST_ENABLER} is not an ancestor of host ${hostHead}`)
    }
    const hostDelta = git(hostRoot, ["diff", "--name-only", `${HOST_ENABLER}..HEAD`, "--"])
        .split(/\r?\n/)
        .filter(Boolean)
    const expectedHostDelta = [
        "packages/core/test/config/config.test.ts",
        "packages/opencode/src/session/processor.ts",
    ]
    if (JSON.stringify(hostDelta) !== JSON.stringify(expectedHostDelta)) {
        throw new Error(`Unexpected host delta from enabler: ${JSON.stringify(hostDelta)}`)
    }

    const digest = async (file: string): Promise<string> =>
        crypto
            .createHash("sha256")
            .update(await fs.readFile(file))
            .digest("hex")
    const distIndex = path.join(icmRoot, "dist", "index.js")
    const distWasm = path.join(
        icmRoot,
        "dist",
        "lib",
        "accounting",
        "assets",
        "claude_utok_wasm_v5.wasm",
    )
    const [distIndexSha256, wasmSha256, distIndexStat, wasmStat] = await Promise.all([
        digest(distIndex),
        digest(distWasm),
        fs.stat(distIndex),
        fs.stat(distWasm),
    ])
    if (distIndexSha256 !== EXPECTED_DIST_INDEX_SHA256) {
        throw new Error(
            `Compiled ICM identity drifted: dist/index.js expected ${EXPECTED_DIST_INDEX_SHA256}, got ${distIndexSha256}`,
        )
    }
    if (wasmSha256 !== EXPECTED_WASM_SHA256 || wasmStat.size !== EXPECTED_WASM_BYTES) {
        throw new Error(
            `Compiled selected WASM identity drifted: bytes=${wasmStat.size} sha256=${wasmSha256}`,
        )
    }
    const compiledIndexText = await fs.readFile(distIndex, "utf8")
    const compiledExecuteText = await fs.readFile(
        path.join(icmRoot, "dist", "lib", "tools", "execute.js"),
        "utf8",
    )
    const compiledQueueText = await fs.readFile(
        path.join(icmRoot, "dist", "lib", "state", "staged-queue.js"),
        "utf8",
    )
    const compiledHooksText = await fs.readFile(
        path.join(icmRoot, "dist", "lib", "hooks.js"),
        "utf8",
    )
    const compiledPersistenceText = await fs.readFile(
        path.join(icmRoot, "dist", "lib", "state", "persistence.js"),
        "utf8",
    )
    for (const [label, text, marker] of [
        ["dist/index.js", compiledIndexText, "createOrdinaryCounterRegistry"],
        ["dist/lib/tools/execute.js", compiledExecuteText, "V3-bound-real"],
        ["dist/lib/state/staged-queue.js", compiledQueueText, "legacyPlannedTokens"],
        ["dist/lib/state/staged-queue.js", compiledQueueText, "countedContributions"],
        ["dist/lib/hooks.js", compiledHooksText, "ordinaryBodyProfileId"],
        ["dist/lib/state/persistence.js", compiledPersistenceText, "outputRepresentationAuthority"],
        [
            "dist/lib/state/persistence.js",
            compiledPersistenceText,
            "loadAllSessionStatsFromCounters",
        ],
        [
            "dist/lib/state/persistence.js",
            compiledPersistenceText,
            "export const PERSISTED_VERSION = 7;",
        ],
    ] as const) {
        if (!text.includes(marker)) {
            throw new Error(`${label} lacks Phase-C marker ${marker}`)
        }
    }

    const trackedBuildInputs = git(icmRoot, [
        "ls-files",
        "--",
        "package.json",
        "tsconfig.json",
        "index.ts",
        "lib",
        "scripts/clean.mjs",
        "scripts/copy-runtime-assets.mjs",
        "scripts/generate-prompts.ts",
    ])
        .split(/\r?\n/)
        .filter(Boolean)
        .map((entry) => path.join(icmRoot, entry))
    const generatedBuildInputs = (
        await Promise.all(
            [
                path.join(icmRoot, "lib", "prompts", "_codegen"),
                path.join(icmRoot, "lib", "log-maintenance", "_codegen"),
            ].map(async (directory) =>
                (await fs.readdir(directory, { withFileTypes: true }))
                    .filter((entry) => entry.isFile() && entry.name.endsWith(".generated.ts"))
                    .map((entry) => path.join(directory, entry.name)),
            ),
        )
    ).flat()
    const sourceCandidates = [...new Set([...trackedBuildInputs, ...generatedBuildInputs])]
    const requiredSourceWitnesses = [
        "package.json",
        "tsconfig.json",
        "index.ts",
        "lib/config.ts",
        "lib/prompts/system.md",
        "lib/prompts/_codegen/system.generated.ts",
        "lib/log-maintenance/_codegen/reader.generated.ts",
        "scripts/clean.mjs",
        "scripts/copy-runtime-assets.mjs",
        "scripts/generate-prompts.ts",
    ]
    for (const witness of requiredSourceWitnesses) {
        if (!sourceCandidates.includes(path.join(icmRoot, witness))) {
            throw new Error(`Build-input selector missed required witness ${witness}`)
        }
    }
    const sourceStats = await Promise.all(sourceCandidates.map((entry) => fs.stat(entry)))
    const newestPhaseCSourceMtimeMs = Math.max(...sourceStats.map((entry) => entry.mtimeMs))
    const assertDistFresh = (distMtimeMs: number, sourceMtimeMs: number, label: string): void => {
        if (distMtimeMs + 1 < sourceMtimeMs) {
            throw new Error(
                `Compiled dist predates ${label}: dist=${distMtimeMs} source=${sourceMtimeMs}`,
            )
        }
    }
    let stalenessNegativeControlPassed = false
    try {
        assertDistFresh(0, 2, "synthetic newer source")
    } catch {
        stalenessNegativeControlPassed = true
    }
    if (!stalenessNegativeControlPassed) throw new Error("Dist-staleness negative control was void")
    assertDistFresh(distIndexStat.mtimeMs, newestPhaseCSourceMtimeMs, "selected build-input set")

    const nonce = `${Date.now()}-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`
    const runRoot = path.join(realTempParent, `cp053-054-phase-c-${nonce}`)
    await fs.mkdir(runRoot, { recursive: false })

    const mkdirChild = async (parent: string, name: string): Promise<string> => {
        const parentStat = await fs.stat(parent)
        if (!parentStat.isDirectory()) throw new Error(`Parent is not a directory: ${parent}`)
        if (path.basename(name) !== name)
            throw new Error(`Child name is not one component: ${name}`)
        const child = path.join(parent, name)
        await fs.mkdir(child, { recursive: false })
        return child
    }
    const roots = {
        config: await mkdirChild(runRoot, "config"),
        state: await mkdirChild(runRoot, "state"),
        cache: await mkdirChild(runRoot, "cache"),
        data: await mkdirChild(runRoot, "data"),
        temp: await mkdirChild(runRoot, "temp"),
        home: await mkdirChild(runRoot, "home"),
        managed: await mkdirChild(runRoot, "managed"),
        project: await mkdirChild(runRoot, "project"),
        evidence: await mkdirChild(runRoot, "evidence"),
    }
    const configOpencode = await mkdirChild(roots.config, "opencode")
    const cacheOpencode = await mkdirChild(roots.cache, "opencode")
    const projectOpencode = await mkdirChild(roots.project, ".opencode")
    const homeOpencode = await mkdirChild(roots.home, ".opencode")
    const logs = await mkdirChild(configOpencode, "logs")
    const icmLogs = await mkdirChild(logs, "icm")
    await mkdirChild(icmLogs, "context")
    await fs.writeFile(path.join(cacheOpencode, "version"), "14", { flag: "wx" })

    // Config's current source always checks that @opencode-ai/plugin is represented in each
    // discovered config directory. Seed an already-satisfied, empty local dependency envelope so
    // the check performs no Arborist/npm installation. The fixture uses the real workspace/plugin
    // packages already installed in the two supplied worktrees.
    const provisionSatisfiedConfigDirectory = async (directory: string): Promise<void> => {
        await mkdirChild(directory, "node_modules")
        await fs.writeFile(path.join(directory, ".gitignore"), "node_modules\n", { flag: "wx" })
        await fs.writeFile(
            path.join(directory, "package.json"),
            `${JSON.stringify({ private: true, dependencies: { "@opencode-ai/plugin": "1.17.11" } }, null, 4)}\n`,
            { flag: "wx" },
        )
        await fs.writeFile(
            path.join(directory, "package-lock.json"),
            `${JSON.stringify(
                {
                    name: "cp053-no-install-envelope",
                    lockfileVersion: 3,
                    requires: true,
                    packages: {
                        "": {
                            dependencies: { "@opencode-ai/plugin": "1.17.11" },
                        },
                    },
                },
                null,
                4,
            )}\n`,
            { flag: "wx" },
        )
    }
    for (const directory of [configOpencode, projectOpencode, homeOpencode, roots.managed]) {
        await provisionSatisfiedConfigDirectory(directory)
    }

    const retainedRg = "C:\\ai-work\\DTD\\test-home\\cache\\opencode\\bin\\rg.exe"
    const retainedRgStat = await fs.stat(retainedRg)
    if (!retainedRgStat.isFile()) throw new Error(`Retained rg is not a file: ${retainedRg}`)
    const cacheBin = await mkdirChild(cacheOpencode, "bin")
    await fs.copyFile(retainedRg, path.join(cacheBin, "rg.exe"), fs.constants.COPYFILE_EXCL)

    const icmConfig = {
        $schema: url.pathToFileURL(path.join(icmRoot, "icm.schema.json")).href,
        enabled: true,
        debug: true,
        snapshots: "off",
        manageNotification: "off",
        commands: { enabled: false },
        stepProtection: { enabled: false, steps: 0 },
        protectedUserMessages: true,
        contextAwareness: {
            enabled: true,
            mode: "cyclic",
            thresholds: { advisory: 0, managementPhase: 5, critical: 95 },
            accumulationInterval: { cyclic: 0, optimize: 150_000 },
            assessmentStepLimit: 20,
            hardFloor: { enabled: false, retentionPct: 0 },
            promotion: { enabled: true },
            reset: { enabled: false, cyclicTriggerCount: 4 },
            overflowProtection: {
                enabled: true,
                safetyMargin: 4_000,
                operationalRoom: 12_000,
                deprioritizeBelowTokens: 8_000,
                maxWithheldOutputs: 16,
                reRunSafeTools: ["read"],
                excludedTools: [],
            },
            sunsetSteps: 20,
            stepProtection: 0,
            statusInjection: "every-step",
            positionHints: false,
            capacityListRefresh: true,
            manageableListCap: 0,
            maxRearms: 0,
            disabledAgents: [],
        },
        tools: {
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "allow", showCompression: false },
            prune: { permission: "allow" },
        },
    }
    await fs.writeFile(
        path.join(configOpencode, "icm.jsonc"),
        `${JSON.stringify(icmConfig, null, 4)}\n`,
        { flag: "wx" },
    )

    const observationLog = path.join(roots.evidence, "bridge-observations.jsonl")
    const fixturePlugin = path.join(roots.project, "cp-053-fixture-plugin.mjs")
    const fixturePluginText = `import { appendFile } from "node:fs/promises"

const observationLog = process.env.CP053_OBSERVATION_LOG
if (!observationLog) throw new Error("CP053_OBSERVATION_LOG is required")

const body = [
    "CP053_BODY_BEGIN",
    ("naïve café's tokenizer-boundary 🙂 Δέλτα co-operate can't won't — 研究 " +
        "ordinary-body-accounting confusable-fixture line\\n").repeat(700),
    "CP053_BODY_END",
].join("\\n")

async function record(kind, value) {
    await appendFile(observationLog, JSON.stringify({ kind, ...value }) + "\\n")
}

export default async function cp053FixturePlugin(input) {
    const originalMessages = input.client.session.messages.bind(input.client.session)
    input.client.session.messages = async (args) => {
        try {
            const bridgeEnabled =
                process.env.CP053_BRIDGE_IN_PROCESS_SESSION_CLIENT === "1" && args?.path?.id
            const bridge = globalThis[Symbol.for("cp053.host.session-messages.v1")]
            const response = bridgeEnabled
                ? { data: await bridge(args.path.id) }
                : await originalMessages(args)
            const payload = response?.data ?? response
            await record("client.session.messages", {
                args,
                bridgeEnabled,
                responseKeys: response && typeof response === "object" ? Object.keys(response) : [],
                responseIsArray: Array.isArray(response),
                dataIsArray: Array.isArray(response?.data),
                payloadType: Array.isArray(payload) ? "array" : typeof payload,
                payloadLength: Array.isArray(payload) ? payload.length : undefined,
                messageIDs: Array.isArray(payload)
                    ? payload.map((message) => message?.info?.id).filter(Boolean)
                    : [],
            })
            return response
        } catch (error) {
            await record("client.session.messages.error", { args, error: String(error) })
            throw error
        }
    }
    return {
        "chat.params": async (input) => {
            await record("chat.params", {
                sessionID: input?.sessionID,
                assistantMessageID: input?.assistantMessageID,
                providerID: input?.model?.providerID,
                modelID: input?.model?.id,
                apiModelID: input?.model?.api?.id,
            })
        },
        tool: {
            cp053_fixture_body: {
                description: "Return the deterministic CP-ctx-053 local-mock body.",
                args: {},
                async execute(_args, ctx) {
                    await record("tool.execute", {
                        sessionID: ctx?.sessionID,
                        messageID: ctx?.messageID,
                        callID: ctx?.callID,
                        bodyLength: body.length,
                    })
                    return body
                },
            },
        },
    }
}
`
    await fs.writeFile(fixturePlugin, fixturePluginText, { flag: "wx" })

    const allowedInherited = [
        "PATH",
        "SystemRoot",
        "SYSTEMROOT",
        "WINDIR",
        "ComSpec",
        "COMSPEC",
        "PATHEXT",
    ]
    const childEnv: Record<string, string> = {}
    for (const name of allowedInherited) {
        const value = process.env[name]
        if (value) childEnv[name] = value
    }
    Object.assign(childEnv, {
        NO_COLOR: "1",
        TSX_DISABLE_CACHE: "1",
        TEMP: roots.temp,
        TMP: roots.temp,
        TMPDIR: roots.temp,
        HOME: roots.home,
        USERPROFILE: roots.home,
        XDG_CONFIG_HOME: roots.config,
        XDG_STATE_HOME: roots.state,
        XDG_CACHE_HOME: roots.cache,
        XDG_DATA_HOME: roots.data,
        OPENCODE_TEST_HOME: roots.home,
        OPENCODE_TEST_MANAGED_CONFIG_DIR: roots.managed,
        OPENCODE_DB: ":memory:",
        OPENCODE_MODELS_PATH: path.join(
            hostPackageRoot,
            "test",
            "tool",
            "fixtures",
            "models-api.json",
        ),
        OPENCODE_EXPERIMENTAL_EVENT_SYSTEM: "true",
        OPENCODE_EXPERIMENTAL_WORKSPACES: "true",
        OPENCODE_DISABLE_PROJECT_CONFIG: "true",
        OPENCODE_DISABLE_DEFAULT_PLUGINS: "true",
        OPENCODE_DISABLE_EMBEDDED_WEB_UI: "true",
        OPENCODE_DISABLE_EXTERNAL_SKILLS: "true",
        OPENCODE_DISABLE_LSP_DOWNLOAD: "true",
        OPENCODE_DISABLE_MODELS_FETCH: "true",
        OPENCODE_DISABLE_CLAUDE_CODE: "true",
        CP053_RUN_ROOT: runRoot,
        CP053_EVIDENCE_ROOT: roots.evidence,
        CP053_PROJECT_ROOT: roots.project,
        CP053_HOST_ROOT: hostRoot,
        OPENCODE_PACKAGE_ROOT: hostPackageRoot,
        ICM_WORKTREE_ROOT: icmRoot,
        CP053_FIXTURE_PLUGIN: fixturePlugin,
        CP053_OBSERVATION_LOG: observationLog,
        CP053_DIST_INDEX_SHA256: distIndexSha256,
        CP053_BRIDGE_IN_PROCESS_SESSION_CLIENT: bridgeInProcessSessionClient ? "1" : "0",
    })

    const ownerManifest = {
        schema: "cp053-054-local-mock-run-v1",
        owner: "Partner-GPT",
        disposition: "retained; no recursive cleanup authorized by this runner",
        createdAt: new Date().toISOString(),
        runRoot,
        roots,
        icm: {
            root: icmRoot,
            head: icmHead,
            productCommit: EXPECTED_PRODUCT_COMMIT,
            productTree: EXPECTED_PRODUCT_TREE,
            productTreeDeltaExcludingRunner: productTreeDelta.length,
            untrackedPhaseCProductPaths: productUntracked.length,
            treeSelectorControl: {
                sourceCount: controlPaths.length,
                excludedWitness: controlExcluded,
                filteredCount: filteredControl.length,
                passed: true,
            },
            buildInputCount: sourceCandidates.length,
            trackedBuildInputCount: trackedBuildInputs.length,
            generatedBuildInputCount: generatedBuildInputs.length,
            buildInputWitnesses: requiredSourceWitnesses,
            stalenessNegativeControlPassed,
            distIndexSha256,
            distIndexBytes: distIndexStat.size,
            distIndexMtime: distIndexStat.mtime.toISOString(),
            newestPhaseCSourceMtime: new Date(newestPhaseCSourceMtimeMs).toISOString(),
            wasmSha256,
            wasmBytes: wasmStat.size,
        },
        host: {
            root: hostRoot,
            packageRoot: hostPackageRoot,
            head: hostHead,
            enabler: HOST_ENABLER,
            hostDelta,
        },
        childEnvironmentKeys: Object.keys(childEnv).sort(),
        inProcessSessionClientBridge: bridgeInProcessSessionClient,
    }
    await fs.writeFile(
        path.join(runRoot, "cp053-054-owner.json"),
        `${JSON.stringify(ownerManifest, null, 4)}\n`,
        { flag: "wx" },
    )

    console.log(`CP053/054 retained run root: ${runRoot}`)
    const child = spawnSync(process.execPath, [scriptPath, CHILD_FLAG], {
        cwd: runRoot,
        env: childEnv,
        encoding: "utf8",
        windowsHide: true,
        timeout: 120_000,
    })
    const parentResult = {
        schema: "cp053-054-local-mock-parent-result-v1",
        completedAt: new Date().toISOString(),
        childStatus: child.status,
        childSignal: child.signal,
        childError: child.error?.message,
        stdout: child.stdout,
        stderr: child.stderr,
        retainedRunRoot: runRoot,
    }
    await fs.writeFile(
        path.join(roots.evidence, "parent-result.json"),
        `${JSON.stringify(parentResult, null, 4)}\n`,
        { flag: "wx" },
    )
    if (child.stdout) {
        const concise = child.stdout
            .split(/\r?\n/)
            .filter(
                (line) =>
                    line.startsWith("CP053/054 ") ||
                    line.startsWith("CP053 ") ||
                    line.startsWith("CP053_"),
            )
            .join("\n")
        if (concise) process.stdout.write(`${concise}\n`)
    }
    if (child.stderr) process.stderr.write(child.stderr)
    console.log(`CP053_054_RETAINED_ROOT=${runRoot}`)
    if (child.error) throw child.error
    if (child.status !== 0) {
        throw new Error(
            `CP053/054 child failed with status ${child.status}; evidence retained at ${runRoot}`,
        )
    }
}

async function runChild(): Promise<void> {
    const runRoot = requiredEnv("CP053_RUN_ROOT")
    const evidenceRoot = requiredEnv("CP053_EVIDENCE_ROOT")
    const projectRoot = requiredEnv("CP053_PROJECT_ROOT")
    const hostRoot = requiredEnv("CP053_HOST_ROOT")
    const hostPackageRoot = requiredEnv("OPENCODE_PACKAGE_ROOT")
    const icmRoot = requiredEnv("ICM_WORKTREE_ROOT")
    const fixturePlugin = requiredEnv("CP053_FIXTURE_PLUGIN")
    const observationLog = requiredEnv("CP053_OBSERVATION_LOG")

    if (process.env.TSX_DISABLE_CACHE !== "1") {
        throw new Error("TSX_DISABLE_CACHE=1 must be present before the child starts")
    }
    for (const name of ["XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME"]) {
        const value = requiredEnv(name)
        if (!normalizePath(value).startsWith(`${normalizePath(runRoot)}/`)) {
            throw new Error(`${name} escaped retained run root: ${value}`)
        }
    }
    const prohibitedEnvironment = Object.keys(process.env).filter(
        (name) =>
            /(?:API[_-]?KEY|ACCESS[_-]?TOKEN|AUTH[_-]?TOKEN|SECRET|PASSWORD|CREDENTIAL)/i.test(
                name,
            ) ||
            name === "OPENCODE_CONFIG" ||
            name === "OPENCODE_CONFIG_CONTENT" ||
            name === "OPENCODE_CONFIG_DIR" ||
            name === "OPENCODE_PURE",
    )
    if (prohibitedEnvironment.length > 0) {
        throw new Error(`Prohibited child environment keys: ${prohibitedEnvironment.join(", ")}`)
    }

    type FetchRecord = {
        url: string
        origin: string
        allowed: boolean
        control: boolean
    }
    const nativeFetch = globalThis.fetch.bind(globalThis)
    const allowedFetchOrigins = new Set<string>()
    const fetchRecords: FetchRecord[] = []
    let fetchControl = false
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const rawUrl =
            typeof input === "string" || input instanceof URL
                ? String(input)
                : typeof (input as Request)?.url === "string"
                  ? (input as Request).url
                  : ""
        const parsed = new URL(rawUrl)
        const allowed =
            parsed.protocol === "http:" &&
            (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") &&
            allowedFetchOrigins.has(parsed.origin)
        fetchRecords.push({
            url: parsed.href,
            origin: parsed.origin,
            allowed,
            control: fetchControl,
        })
        if (!allowed) throw new Error(`CP053 fetch guard blocked ${parsed.href}`)
        return nativeFetch(input, init)
    }) as typeof fetch

    fetchControl = true
    let fetchNegativeControlPassed = false
    try {
        await globalThis.fetch("https://cp053-negative-control.invalid/blocked")
    } catch (error) {
        fetchNegativeControlPassed = String(error).includes("CP053 fetch guard blocked")
    } finally {
        fetchControl = false
    }
    if (!fetchNegativeControlPassed) {
        throw new Error("Fetch guard negative control did not discriminate")
    }

    const [assertModule, crypto, fs, path, moduleApi, urlApi, bunTest] = await Promise.all([
        import("node:assert/strict"),
        import("node:crypto"),
        import("node:fs/promises"),
        import("node:path"),
        import("node:module"),
        import("node:url"),
        import("bun:test"),
    ])
    const assert = assertModule.default
    for (const directory of [
        runRoot,
        evidenceRoot,
        projectRoot,
        hostRoot,
        hostPackageRoot,
        icmRoot,
    ]) {
        assert.equal(
            (await fs.stat(directory)).isDirectory(),
            true,
            `not a directory: ${directory}`,
        )
    }

    // Start outside the host so its bunfig preload cannot outrun the XDG/egress setup. The actual
    // host imports and execution still occur with packages/opencode as cwd, matching its test rules.
    assert.equal(normalizePath(process.cwd()), normalizePath(runRoot))
    process.chdir(hostPackageRoot)
    assert.equal(normalizePath(process.cwd()), normalizePath(hostPackageRoot))

    const hostRequire = moduleApi.createRequire(path.join(hostPackageRoot, "package.json"))
    const packageModule = (specifier: string): Promise<any> =>
        import(urlApi.pathToFileURL(hostRequire.resolve(specifier)).href)
    const hostModule = (relativePath: string): Promise<any> =>
        import(urlApi.pathToFileURL(path.join(hostPackageRoot, relativePath)).href)

    const { Effect, Exit, Layer, Queue } = await packageModule("effect")

    // Calibrated Npm.add trap. Load the real module under a query identity, replace only `add`,
    // register the mock under every resolution spelling used here, and prove the canonical URL hits
    // the trap before any provider/plugin import. Production calls then fail immediately and count.
    const npmResolved = hostRequire.resolve("@opencode-ai/core/npm")
    const npmUrl = urlApi.pathToFileURL(npmResolved).href
    const realNpm = await import(`${npmUrl}?cp053-real=${crypto.randomUUID()}`)
    const npmAddAttempts: string[] = []
    const npmInstallAttempts: Array<{ dir: string; add: string[] }> = []
    const trappedAdd = async (pkg: string): Promise<never> => {
        npmAddAttempts.push(pkg)
        throw new Error(`CP053 Npm.add trap blocked ${pkg}`)
    }
    const noInstallNpmService = realNpm.Npm.Service.of({
        add: (pkg: string) => Effect.die(new Error(`CP053 Npm service add trap blocked ${pkg}`)),
        install: (dir: string, input?: { add?: Array<{ name: string; version?: string }> }) =>
            Effect.sync(() => {
                npmInstallAttempts.push({
                    dir,
                    add: (input?.add ?? []).map((entry) =>
                        [entry.name, entry.version].filter(Boolean).join("@"),
                    ),
                })
            }),
        which: () => Effect.succeed(undefined),
    })
    const noInstallNpmLayer = Layer.succeed(realNpm.Npm.Service, noInstallNpmService)
    const mockedNpm = {
        ...realNpm,
        add: trappedAdd,
        layer: noInstallNpmLayer,
        defaultLayer: noInstallNpmLayer,
        Npm: Object.freeze({
            ...realNpm.Npm,
            add: trappedAdd,
            layer: noInstallNpmLayer,
            defaultLayer: noInstallNpmLayer,
        }),
    }
    for (const specifier of ["@opencode-ai/core/npm", npmResolved, npmUrl]) {
        bunTest.mock.module(specifier, () => mockedNpm)
    }
    const npmProbe = await import(npmUrl)
    let npmNegativeControlPassed = false
    try {
        await npmProbe.Npm.add("cp053-negative-control-package")
    } catch (error) {
        npmNegativeControlPassed = String(error).includes("CP053 Npm.add trap blocked")
    }
    assert.equal(npmNegativeControlPassed, true, "Npm.add negative control did not discriminate")
    assert.deepEqual(npmAddAttempts, ["cp053-negative-control-package"])
    npmAddAttempts.length = 0

    // Observe the actual compiled logger's structured arguments before its text formatter omits
    // large objects. This changes no product decision or state: every call still reaches the
    // original method. It is the permitted test-spy seam for the process-only M/L pair and the
    // seven-term overflow projection, neither of which is persisted by design.
    type LoggerEvent = { message: string; data: any }
    const loggerEvents: LoggerEvent[] = []
    const compiledLoggerModule = await import(
        urlApi.pathToFileURL(path.join(icmRoot, "dist", "lib", "logger.js")).href
    )
    const compiledLoggerPrototype = compiledLoggerModule.Logger.prototype as {
        debug(message: string, data?: unknown): void
    }
    const originalLoggerDebug = compiledLoggerPrototype.debug
    compiledLoggerPrototype.debug = function (message: string, data?: unknown): void {
        let captured = data
        try {
            captured = structuredClone(data)
        } catch {
            // Logger data is expected to be plain. A non-cloneable diagnostic remains observable
            // by reference rather than making the spy change product behavior.
        }
        loggerEvents.push({ message, data: captured })
        return originalLoggerDebug.call(this, message, data)
    }

    const { NodeFileSystem } = await packageModule("@effect/platform-node")
    const { FetchHttpClient } = await packageModule("effect/unstable/http")
    const { CrossSpawnSpawner } = await packageModule("@opencode-ai/core/cross-spawn-spawner")
    const { Database } = await packageModule("@opencode-ai/core/database/database")
    const { FSUtil } = await packageModule("@opencode-ai/core/fs-util")
    const { Global } = await packageModule("@opencode-ai/core/global")
    const { locationServiceMapLayer } = await packageModule("@opencode-ai/core/location-services")
    const { ModelV2 } = await packageModule("@opencode-ai/core/model")
    const { ProviderV2 } = await packageModule("@opencode-ai/core/provider")
    const { Ripgrep } = await packageModule("@opencode-ai/core/ripgrep")

    const { EventV2Bridge } = await hostModule("src/event-v2-bridge.ts")
    const { Agent: AgentSvc } = await hostModule("src/agent/agent.ts")
    const { BackgroundJob } = await hostModule("src/background/job.ts")
    const { Command } = await hostModule("src/command/index.ts")
    const { Config } = await hostModule("src/config/config.ts")
    const { Env } = await hostModule("src/env/index.ts")
    const { RuntimeFlags } = await hostModule("src/effect/runtime-flags.ts")
    const { Format } = await hostModule("src/format/index.ts")
    const { Git } = await hostModule("src/git/index.ts")
    const { Image } = await hostModule("src/image/image.ts")
    const { LSP } = await hostModule("src/lsp/lsp.ts")
    const { MCP } = await hostModule("src/mcp/index.ts")
    const { Permission } = await hostModule("src/permission/index.ts")
    const { Plugin } = await hostModule("src/plugin/index.ts")
    const { Provider: ProviderSvc } = await hostModule("src/provider/provider.ts")
    const { Question } = await hostModule("src/question/index.ts")
    const { Instruction } = await hostModule("src/session/instruction.ts")
    const { LLM } = await hostModule("src/session/llm.ts")
    const { AttachmentCoordinator } = await hostModule("src/session/attachment/coordinator.ts")
    const { SessionClosure } = await hostModule("src/session/closure/coordinator.ts")
    const { SessionCompaction } = await hostModule("src/session/compaction.ts")
    const { SessionPhysical } = await hostModule("src/session/physical-interrupt.ts")
    const { SessionProcessor } = await hostModule("src/session/processor.ts")
    const { SessionPrompt } = await hostModule("src/session/prompt.ts")
    const { SessionRevert } = await hostModule("src/session/revert.ts")
    const { SessionRunState } = await hostModule("src/session/run-state.ts")
    const { Session } = await hostModule("src/session/session.ts")
    const { SessionStatus } = await hostModule("src/session/status.ts")
    const { SessionSummary } = await hostModule("src/session/summary.ts")
    const { SystemPrompt } = await hostModule("src/session/system.ts")
    const { Todo } = await hostModule("src/session/todo.ts")
    const { Skill } = await hostModule("src/skill/index.ts")
    const { Snapshot } = await hostModule("src/snapshot/index.ts")
    const { ToolRegistry } = await hostModule("src/tool/registry.ts")
    const { Truncate } = await hostModule("src/tool/truncate.ts")
    const { initProjectors } = await hostModule("src/server/projectors.ts")
    const { TestInstance, provideInstanceEffect, testInstanceStoreLayer } =
        await hostModule("test/fixture/fixture.ts")
    const { raw, TestLLMServer } = await hostModule("test/lib/llm-server.ts")
    initProjectors()
    assert.equal(
        normalizePath(Global.Path.home),
        normalizePath(requiredEnv("OPENCODE_TEST_HOME")),
        "host Global.Path.home escaped the retained root",
    )

    const modelRef = {
        providerID: ProviderV2.ID.make(PROVIDER_ID),
        modelID: ModelV2.ID.make(MODEL_ALIAS),
    }
    const summaryLayer = Layer.succeed(
        SessionSummary.Service,
        SessionSummary.Service.of({
            summarize: () => Effect.void,
            diff: () => Effect.succeed([]),
            computeDiff: () => Effect.succeed([]),
        }),
    )
    const lspLayer = Layer.succeed(
        LSP.Service,
        LSP.Service.of({
            init: () => Effect.void,
            status: () => Effect.succeed([]),
            hasClients: () => Effect.succeed(false),
            touchFile: () => Effect.void,
            diagnostics: () => Effect.succeed({}),
            hover: () => Effect.succeed(undefined),
            definition: () => Effect.succeed([]),
            references: () => Effect.succeed([]),
            implementation: () => Effect.succeed([]),
            documentSymbol: () => Effect.succeed([]),
            workspaceSymbol: () => Effect.succeed([]),
            prepareCallHierarchy: () => Effect.succeed([]),
            incomingCalls: () => Effect.succeed([]),
            outgoingCalls: () => Effect.succeed([]),
        }),
    )
    const makeMcpLayer = () =>
        Layer.succeed(
            MCP.Service,
            MCP.Service.of({
                status: () => Effect.succeed({}),
                clients: () => Effect.succeed({}),
                instructions: () => Effect.succeed([]),
                tools: () => Effect.succeed({}),
                prompts: () => Effect.succeed({}),
                resources: () => Effect.succeed({}),
                resourceTemplates: () => Effect.succeed({}),
                add: () => Effect.succeed({ status: { status: "disabled" as const } }),
                connect: () => Effect.void,
                disconnect: () => Effect.void,
                getPrompt: () => Effect.succeed(undefined),
                readResource: () => Effect.succeed(undefined),
                startAuth: () => Effect.die(new Error("unexpected MCP auth")),
                authenticate: () => Effect.die(new Error("unexpected MCP auth")),
                finishAuth: () => Effect.die(new Error("unexpected MCP auth")),
                removeAuth: () => Effect.void,
                supportsOAuth: () => Effect.succeed(false),
                hasStoredTokens: () => Effect.succeed(false),
                getAuthStatus: () => Effect.succeed("not_authenticated" as const),
            }),
        )

    const makeHostLayer = () => {
        const session = Session.defaultLayer
        const config = Config.defaultLayer
        const events = EventV2Bridge.defaultLayer
        const flags = RuntimeFlags.layer({
            experimentalEventSystem: true,
            experimentalWorkspaces: true,
            disableDefaultPlugins: true,
            disableEmbeddedWebUi: true,
            disableExternalSkills: true,
            disableLspDownload: true,
            disableClaudeCodePrompt: true,
            disableClaudeCodeSkills: true,
        })
        const plugins = Plugin.layer.pipe(
            Layer.provide(events),
            Layer.provide(config),
            Layer.provide(flags),
        )
        const status = SessionStatus.layer.pipe(Layer.provideMerge(events))
        const run = SessionPhysical.layer.pipe(
            Layer.provideMerge(SessionRunState.layer.pipe(Layer.provide(status))),
            Layer.provideMerge(SessionClosure.defaultLayer),
        )
        const infra = Layer.mergeAll(NodeFileSystem.layer, CrossSpawnSpawner.defaultLayer)
        const deps = Layer.mergeAll(
            session,
            SessionClosure.defaultLayer,
            AttachmentCoordinator.defaultLayer,
            Snapshot.defaultLayer,
            LLM.defaultLayer,
            Env.defaultLayer,
            AgentSvc.defaultLayer,
            Command.defaultLayer,
            Permission.defaultLayer,
            plugins,
            config,
            ProviderSvc.defaultLayer,
            lspLayer,
            makeMcpLayer(),
            FSUtil.defaultLayer,
            BackgroundJob.defaultLayer,
            status,
            Database.defaultLayer,
            events,
        ).pipe(Layer.provideMerge(infra))
        const question = Question.layer.pipe(Layer.provideMerge(deps))
        const todo = Todo.layer.pipe(Layer.provideMerge(deps))
        const registry = ToolRegistry.layer.pipe(
            Layer.provide(Skill.defaultLayer),
            Layer.provide(FetchHttpClient.layer),
            Layer.provide(CrossSpawnSpawner.defaultLayer),
            Layer.provide(Git.defaultLayer),
            Layer.provide(Ripgrep.defaultLayer),
            Layer.provide(Format.defaultLayer),
            Layer.provide(flags),
            Layer.provideMerge(todo),
            Layer.provideMerge(question),
            Layer.provideMerge(deps),
        )
        const truncate = Truncate.layer.pipe(Layer.provideMerge(deps))
        const processor = SessionProcessor.layer.pipe(
            Layer.provide(summaryLayer),
            Layer.provide(Image.defaultLayer),
            Layer.provide(flags),
            Layer.provideMerge(deps),
        )
        const compaction = SessionCompaction.layer.pipe(
            Layer.provide(flags),
            Layer.provideMerge(processor),
            Layer.provideMerge(deps),
        )
        const prompt = SessionPrompt.layer.pipe(
            Layer.provide(SessionRevert.defaultLayer),
            Layer.provide(Image.defaultLayer),
            Layer.provide(summaryLayer),
            Layer.provideMerge(run),
            Layer.provideMerge(compaction),
            Layer.provideMerge(processor),
            Layer.provideMerge(registry),
            Layer.provideMerge(truncate),
            Layer.provide(Instruction.defaultLayer),
            Layer.provide(
                SystemPrompt.layer.pipe(
                    Layer.provide(Skill.defaultLayer),
                    Layer.provide(locationServiceMapLayer),
                    Layer.provide(deps),
                ),
            ),
            Layer.provide(flags),
            Layer.provideMerge(deps),
            Layer.provide(summaryLayer),
        )
        return Layer.mergeAll(TestLLMServer.layer, prompt).pipe(
            Layer.provide(SessionClosure.defaultLayer),
        )
    }

    const providerConfig = (llmUrl: string) => ({
        $schema: "https://opencode.ai/config.json",
        model: `${PROVIDER_ID}/${MODEL_ALIAS}`,
        small_model: `${PROVIDER_ID}/${MODEL_ALIAS}`,
        logLevel: "ERROR",
        share: "disabled",
        autoupdate: false,
        snapshot: false,
        formatter: false,
        lsp: false,
        instructions: [],
        mcp: {},
        plugin: [
            urlApi.pathToFileURL(fixturePlugin).href,
            urlApi.pathToFileURL(path.join(icmRoot, "dist", "index.js")).href,
        ],
        enabled_providers: [PROVIDER_ID],
        compaction: { auto: false, prune: false, reserved: 8_000 },
        provider: {
            [PROVIDER_ID]: {
                name: "CP053 Local Mock Anthropic",
                id: PROVIDER_ID,
                env: [],
                npm: "@ai-sdk/openai-compatible",
                models: {
                    [MODEL_ALIAS]: {
                        id: API_MODEL_ID,
                        name: "CP053 Opus Alias",
                        attachment: false,
                        reasoning: false,
                        temperature: false,
                        tool_call: true,
                        release_date: "2026-01-01",
                        limit: { context: 1_000_000, output: 10_000 },
                        cost: { input: 0, output: 0 },
                        options: {},
                        modalities: { input: ["text"], output: ["text"] },
                    },
                },
                options: {
                    apiKey: "cp053-loopback-fake-key-not-a-credential",
                    baseURL: llmUrl,
                    includeUsage: true,
                },
            },
        },
    })

    const openAiChunk = (
        delta: Record<string, unknown>,
        finishReason?: string,
        usage?: { input: number; output: number },
    ) => ({
        id: "chatcmpl-cp053",
        object: "chat.completion.chunk",
        choices: [
            {
                delta,
                ...(finishReason ? { finish_reason: finishReason } : {}),
            },
        ],
        ...(usage
            ? {
                  usage: {
                      prompt_tokens: usage.input,
                      completion_tokens: usage.output,
                      total_tokens: usage.input + usage.output,
                  },
              }
            : {}),
    })
    const toolReply = (
        id: string,
        name: string,
        input: unknown,
        usage: { input: number; output: number },
    ) => {
        const args = JSON.stringify(input)
        return raw({
            chunks: [
                openAiChunk({ role: "assistant" }),
                openAiChunk({
                    tool_calls: [
                        {
                            index: 0,
                            id,
                            type: "function",
                            function: { name, arguments: "" },
                        },
                    ],
                }),
                openAiChunk({
                    tool_calls: [{ index: 0, function: { arguments: args } }],
                }),
                openAiChunk({}, "tool_calls", usage),
            ],
        })
    }
    const textReply = (text: string, usage: { input: number; output: number }) =>
        raw({
            chunks: [
                openAiChunk({ role: "assistant" }),
                openAiChunk({ content: text }),
                openAiChunk({}, "stop", usage),
            ],
        })

    function collectStrings(value: unknown, result: string[] = []): string[] {
        if (typeof value === "string") result.push(value)
        else if (Array.isArray(value)) {
            for (const item of value) collectStrings(item, result)
        } else if (value && typeof value === "object") {
            for (const item of Object.values(value)) collectStrings(item, result)
        }
        return result
    }

    const program = Effect.gen(function* () {
        const testInstance = yield* TestInstance
        assert.equal(normalizePath(testInstance.directory), normalizePath(projectRoot))
        const llm = yield* TestLLMServer
        const llmOrigin = new URL(llm.url).origin
        assert.equal(new URL(llm.url).hostname, "127.0.0.1")
        allowedFetchOrigins.add(llmOrigin)

        yield* Effect.promise(() =>
            fs.writeFile(
                path.join(requiredEnv("XDG_CONFIG_HOME"), "opencode", "opencode.json"),
                `${JSON.stringify(providerConfig(llm.url), null, 4)}\n`,
                { flag: "wx" },
            ),
        )
        const config = yield* Config.Service
        const plugin = yield* Plugin.Service
        const prompt = yield* SessionPrompt.Service
        const sessions = yield* Session.Service
        if (process.env.CP053_BRIDGE_IN_PROCESS_SESSION_CLIENT === "1") {
            const bridgeQueue = yield* Queue.unbounded()
            yield* Effect.forkScoped(
                Effect.forever(
                    Effect.gen(function* () {
                        const request = yield* Queue.take(bridgeQueue)
                        const exit = yield* sessions
                            .messages({ sessionID: request.sessionID })
                            .pipe(Effect.exit)
                        if (Exit.isSuccess(exit)) request.resolve(exit.value)
                        else request.reject(new Error(String(exit.cause)))
                    }),
                ),
            )
            ;(globalThis as any)[Symbol.for("cp053.host.session-messages.v1")] = (
                sessionID: string,
            ) =>
                new Promise((resolve, reject) => {
                    Effect.runFork(Queue.offer(bridgeQueue, { sessionID, resolve, reject }))
                })
        }
        const loadedConfig = yield* config.get()
        assert.equal(loadedConfig.share, "disabled")
        assert.equal(loadedConfig.autoupdate, false)
        assert.equal(loadedConfig.snapshot, false)
        assert.deepEqual(loadedConfig.enabled_providers, [PROVIDER_ID])
        assert.equal(loadedConfig.plugin?.length, 2)

        yield* plugin.init()
        const hooks = yield* plugin.list()
        assert.equal(hooks.length, 2, "only compiled ICM and the local fixture plugin may load")
        const icmHooks = hooks.find(
            (entry: any) => entry?.tool?.compress && entry?.tool?.["execute-management"],
        )
        assert.ok(icmHooks, "compiled ICM registered tool hooks were not found")
        for (const toolName of ["compress", "execute-management"] as const) {
            const registered = icmHooks.tool[toolName]
            const originalExecute = registered.execute.bind(registered)
            registered.execute = async (...args: any[]) => {
                try {
                    return await originalExecute(...args)
                } catch (error) {
                    await fs.appendFile(
                        path.join(evidenceRoot, "registered-tool-errors.log"),
                        `${toolName}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
                    )
                    throw error
                }
            }
        }
        const chat = yield* sessions.create({
            title: "CP053 compiled real-host mock",
            permission: [{ permission: "*", pattern: "*", action: "allow" }],
        })
        const admitUser = (text: string) =>
            prompt.prompt({
                sessionID: chat.id,
                agent: "build",
                model: modelRef,
                noReply: true,
                parts: [{ type: "text", text }],
            })

        yield* admitUser("Create the deterministic CP053 body, then stop.")
        yield* llm.push(
            toolReply(
                "call_cp053_fixture_body",
                "cp053_fixture_body",
                {},
                { input: 110_000, output: 37 },
            ),
            textReply("fixture body created", { input: 120_000, output: 11 }),
        )
        const firstExit = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.exit)
        assert.equal(Exit.isSuccess(firstExit), true, "initial host loop must succeed")
        if (Exit.isFailure(firstExit)) throw new Error("initial host loop failed")
        assert.equal(yield* llm.calls, 2)

        const firstInputs = yield* llm.inputs
        const manageableSurfaces = firstInputs
            .flatMap((entry: unknown) => collectStrings(entry))
            .filter((text: string) => text.includes("<manageable-outputs>"))
        const fixtureSurface = manageableSurfaces.find((text: string) =>
            text.includes("cp053_fixture_body"),
        )
        assert.ok(fixtureSurface, "normal ICM injection must expose the fixture output")
        const refMatch = fixtureSurface.match(/\b(msg\d{4}-[A-Za-z0-9_]+):\s*cp053_fixture_body\b/)
        assert.ok(refMatch, `fixture manageable ref missing from:\n${fixtureSurface}`)
        const outputRef = refMatch[1]
        const fixtureMessageRef = outputRef.split("-")[0]
        assert.match(fixtureMessageRef, /^msg\d{4}$/)

        // The compound output handle proves normal manageability; its prefix is the message-scale
        // boundary for the real compress operation. Explicit bind counts the stored summary/block
        // bytes and therefore exercises V3's representation-specific contract rather than only a
        // same-body prune delta.
        yield* admitUser(
            "Stage the bounded fixture-message compression and explicitly execute the queue.",
        )
        yield* llm.push(
            toolReply(
                "call_cp053_compress",
                "compress",
                {
                    topic: "CP053 compiled-host accounting witness",
                    content: {
                        startId: fixtureMessageRef,
                        endId: fixtureMessageRef,
                        summary:
                            "The deterministic CP053 fixture tool produced the large multilingual body used to distinguish modern and incumbent BODY arithmetic. The exact tool body is replaced by this bounded summary; retained host, queue, and state evidence carries the validation result.",
                    },
                },
                { input: 130_000, output: 41 },
            ),
            toolReply(
                "call_cp053_execute_management",
                "execute-management",
                {},
                { input: 131_000, output: 23 },
            ),
            textReply("management queue explicitly executed", { input: 132_000, output: 13 }),
        )
        const secondExit = yield* prompt.loop({ sessionID: chat.id }).pipe(Effect.exit)
        assert.equal(Exit.isSuccess(secondExit), true, "management host loop must succeed")
        if (Exit.isFailure(secondExit)) throw new Error("management host loop failed")

        const calls = yield* llm.calls
        const inputs = yield* llm.inputs
        const hits = yield* llm.hits
        const pending = yield* llm.pending
        assert.equal(calls, 5, "exactly five scripted provider requests are expected")
        assert.equal(inputs.length, 5)
        assert.equal(hits.length, 5)
        assert.equal(pending, 0)
        for (const hit of hits) {
            assert.equal(hit.url.pathname, "/v1/chat/completions")
        }
        for (const input of inputs) {
            assert.equal(input.model, API_MODEL_ID, "provider must receive the inner API model ID")
        }

        const providerPayload = JSON.stringify(inputs)
        for (const forbidden of [
            "selectedCtokV5Opus",
            "V1-selected",
            "V2-staged-placeholder",
            "V3-bound-real",
            "legacyPathCurrentCount",
        ]) {
            assert.equal(
                providerPayload.includes(forbidden),
                false,
                `counter-internal label leaked into provider context: ${forbidden}`,
            )
        }
        const advertisedToolNames = new Set(
            inputs.flatMap((input: any) =>
                Array.isArray(input.tools)
                    ? input.tools
                          .map((tool: any) => tool?.function?.name)
                          .filter((name: unknown): name is string => typeof name === "string")
                    : [],
            ),
        )
        for (const expected of ["cp053_fixture_body", "compress", "execute-management"]) {
            assert.equal(
                advertisedToolNames.has(expected),
                true,
                `missing registered tool ${expected}`,
            )
        }

        const transcript = yield* sessions.messages({ sessionID: chat.id })
        const toolParts = transcript
            .flatMap((message: any) => message.parts)
            .filter((part: any) => part.type === "tool")
        yield* Effect.promise(() =>
            fs.writeFile(
                path.join(evidenceRoot, "runtime-tool-parts.json"),
                `${JSON.stringify(
                    toolParts.map((part: any) => ({
                        callID: part.callID,
                        tool: part.tool,
                        messageID: part.messageID,
                        status: part.state?.status,
                        error: part.state?.error,
                        outputPreview: String(part.state?.output ?? "").slice(0, 2_000),
                    })),
                    null,
                    4,
                )}\n`,
                { flag: "wx" },
            ),
        )
        const expectedTools = [
            ["call_cp053_fixture_body", "cp053_fixture_body"],
            ["call_cp053_compress", "compress"],
            ["call_cp053_execute_management", "execute-management"],
        ] as const
        const toolWitnesses = expectedTools.map(([callID, tool]) => {
            const part = toolParts.find((candidate: any) => candidate.callID === callID)
            assert.ok(part, `missing persisted host tool part ${callID}`)
            assert.equal(part.tool, tool)
            assert.equal(part.state.status, "completed", `${tool} did not complete`)
            return {
                callID,
                tool,
                messageID: part.messageID,
                status: part.state.status,
                outputPreview: String(part.state.output ?? "").slice(0, 500),
            }
        })
        const fixturePart = toolParts.find((part: any) => part.callID === "call_cp053_fixture_body")
        assert.match(String(fixturePart.state.output), /CP053_BODY_BEGIN/)

        return {
            sessionID: chat.id,
            outputRef,
            fixtureMessageRef,
            providerCalls: calls,
            llmOrigin,
            toolWitnesses,
            transcriptMessageCount: transcript.length,
            providerInputSha256: crypto.createHash("sha256").update(providerPayload).digest("hex"),
        }
    })

    let runtimeWitness: any
    try {
        const bound = program.pipe(
            Effect.provideService(TestInstance, { directory: projectRoot }),
            provideInstanceEffect(projectRoot),
            Effect.provide(testInstanceStoreLayer),
            Effect.provide(CrossSpawnSpawner.defaultLayer),
        )
        runtimeWitness = await Effect.runPromise(
            bound.pipe(Effect.scoped, Effect.provide(makeHostLayer())),
        )
    } finally {
        compiledLoggerPrototype.debug = originalLoggerDebug
        delete (globalThis as any)[Symbol.for("cp053.host.session-messages.v1")]
    }

    async function waitFor<T>(
        label: string,
        read: () => Promise<T | undefined>,
        timeoutMs = 8_000,
    ): Promise<T> {
        const deadline = Date.now() + timeoutMs
        while (Date.now() < deadline) {
            const value = await read()
            if (value !== undefined) return value
            await Bun.sleep(25)
        }
        throw new Error(`Timed out waiting for ${label}`)
    }
    async function filesBelow(root: string): Promise<string[]> {
        const result: string[] = []
        const visit = async (directory: string): Promise<void> => {
            for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
                const full = path.join(directory, entry.name)
                if (entry.isDirectory()) await visit(full)
                else if (entry.isFile()) result.push(full)
            }
        }
        await visit(root)
        return result.sort()
    }

    const logFile = await waitFor("session debug log", async () => {
        const candidates = (
            await filesBelow(path.join(requiredEnv("XDG_CONFIG_HOME"), "opencode"))
        ).filter((file) => file.endsWith(`${runtimeWitness.sessionID}.log`))
        return candidates.length === 1 ? candidates[0] : undefined
    })
    const logText = await waitFor("V3 queue execution log", async () => {
        const text = await fs.readFile(logFile, "utf8")
        return text.includes("Queue executed") && text.includes("legacyPath=V3-bound-real")
            ? text
            : undefined
    })
    const logLines = logText.split(/\r?\n/).filter(Boolean)
    const profileLine = logLines.find(
        (line) =>
            line.includes("Context usage updated") &&
            line.includes(`ordinaryProviderId=${PROVIDER_ID}`) &&
            line.includes(`ordinaryModelId=${MODEL_ALIAS}`) &&
            line.includes(`ordinaryApiModelId=${API_MODEL_ID}`) &&
            line.includes("ordinaryBodyProfileId=selectedCtokV5Opus"),
    )
    assert.ok(profileLine, "accepted reading did not select the exact Opus BODY profile")
    const stageLine = logLines.find(
        (line) => line.includes("Operation staged") && line.includes("tool=compress"),
    )
    assert.ok(stageLine, "real compress tool did not stage an operation")
    const queueLine = logLines.find(
        (line) =>
            line.includes("Queue executed") &&
            line.includes("ordinaryPath=V1-selected") &&
            line.includes("legacyPath=V3-bound-real"),
    )
    assert.ok(queueLine, "real execute-management did not emit the V1/V3 queue witness")
    const numeric = (line: string, field: string): number => {
        const match = line.match(new RegExp(`(?:^|\\s)${field}=(-?\\d+)(?:\\s|$)`))
        if (!match) throw new Error(`Missing ${field} in log line: ${line}`)
        const value = Number(match[1])
        if (!Number.isSafeInteger(value)) throw new Error(`Unsafe ${field}: ${match[1]}`)
        return value
    }
    const v1SelectedBoundReal = numeric(queueLine, "plannedTokens")
    const v1PreAnchorDelta = numeric(queueLine, "preAnchorDelta")
    const v3LegacyBoundReal = numeric(queueLine, "legacyPlannedTokens")
    assert.ok(v1SelectedBoundReal > 0, "V1 selected effect must be a positive reduction")
    assert.ok(v3LegacyBoundReal > 0, "V3 legacy effect must be a positive reduction")
    assert.notEqual(
        v1SelectedBoundReal,
        v3LegacyBoundReal,
        "confusable body must distinguish V1 modern from V3 legacy",
    )
    const counterpartLine = [...logLines]
        .reverse()
        .find(
            (line) =>
                line.includes("Context usage updated") &&
                line.includes("legacyPathCurrentSource=hold"),
        )
    assert.ok(counterpartLine, "post-execute HOLD did not expose the process V3 counterpart")
    const legacyPathCurrentCount = numeric(counterpartLine, "legacyPathCurrentCount")
    const legacyPathBaselineCount = numeric(counterpartLine, "legacyPathBaselineCount")

    const counterpartEventIndex = loggerEvents.findIndex(
        (entry) =>
            entry.message === "Context usage updated" &&
            entry.data?.legacyPathCurrentSource === "hold" &&
            Number.isSafeInteger(entry.data?.count) &&
            Number.isSafeInteger(entry.data?.legacyPathCurrentCount) &&
            entry.data.count !== entry.data.legacyPathCurrentCount,
    )
    assert.ok(
        counterpartEventIndex >= 0,
        "normal real-host execute/HOLD must make the M/L difference observable",
    )
    const counterpartEvent = loggerEvents[counterpartEventIndex]
    const projectionEventIndex = loggerEvents.findIndex(
        (entry, index) => index > counterpartEventIndex && entry.message === "Overflow projection",
    )
    assert.ok(
        projectionEventIndex > counterpartEventIndex,
        "the post-execute real-host request must run overflow projection before provider dispatch",
    )
    const projectionEvent = loggerEvents[projectionEventIndex]
    const projectionComponents = projectionEvent.data?.components
    assert.ok(projectionComponents, "structured overflow projection components were not observed")
    const ordinaryCurrentCount = counterpartEvent.data.count as number
    const legacyCurrentCount = counterpartEvent.data.legacyPathCurrentCount as number
    assert.notEqual(
        ordinaryCurrentCount,
        legacyCurrentCount,
        "projection control is void unless normal execute/HOLD produces M != L",
    )
    const boundGrowthCharge = Math.max(0, Number(projectionEvent.data.boundGrowthCharge ?? 0))
    const suppressionEventsBetween = loggerEvents
        .slice(counterpartEventIndex + 1, projectionEventIndex + 1)
        .filter(
            (entry) =>
                entry.message ===
                    "Compression block suppressed — unrenderable on the authoritative pass" ||
                entry.message === "Compression view rendered with suppressed blocks",
        )
    assert.equal(
        boundGrowthCharge,
        0,
        "this normal-path fixture expects no reconciliation growth charge",
    )
    assert.deepEqual(
        suppressionEventsBetween,
        [],
        "this well-formed bound block must not introduce a suppression charge",
    )
    const unchangedCharges = {
        reasoningCarry: Number(projectionComponents.reasoningCarry),
        postReadingGrowth: Number(projectionComponents.postReadingGrowth),
        imageMediaTokens: Number(projectionComponents.imageMediaTokens),
        providerToolOverhead: Number(projectionComponents.providerToolOverhead),
        futureIcmInjection: Number(projectionComponents.futureIcmInjection),
        messageIdTags: Number(projectionComponents.messageIdTags),
    }
    for (const [name, value] of Object.entries(unchangedCharges)) {
        assert.equal(
            Number.isSafeInteger(value),
            true,
            `projection charge ${name} is not a safe integer`,
        )
        assert.ok(value >= 0, `projection charge ${name} is negative`)
    }
    const actualProjectionBase = Number(projectionComponents.baseTokens)
    const expectedLegacyProjectionBase = legacyCurrentCount + boundGrowthCharge
    const incumbentOrdinaryProjectionBase = ordinaryCurrentCount + boundGrowthCharge
    const projectedFromComponents =
        actualProjectionBase +
        Object.values(unchangedCharges).reduce((sum, value) => sum + value, 0)
    assert.equal(
        Number(projectionEvent.data.projected),
        projectedFromComponents,
        "the seven-term projection must retain its unchanged charges",
    )
    const projectionUsesLegacyPath = actualProjectionBase === expectedLegacyProjectionBase
    const projectionUsesOrdinaryPath = actualProjectionBase === incumbentOrdinaryProjectionBase

    const stateFile = await waitFor("persisted ICM sidecar", async () => {
        const candidate = path.join(
            requiredEnv("XDG_DATA_HOME"),
            "opencode",
            "storage",
            "plugin",
            "icm",
            `${runtimeWitness.sessionID}.json`,
        )
        try {
            return (await fs.stat(candidate)).isFile() ? candidate : undefined
        } catch {
            return undefined
        }
    })
    const persisted = JSON.parse(await fs.readFile(stateFile, "utf8"))
    assert.equal(persisted.persistedVersion, 7)
    assert.equal(persisted.outputRepresentationAuthority, "journal")
    const persistedSession = persisted.session
    assert.ok(persistedSession, "v7 envelope must contain the persisted session payload")
    assert.equal(persistedSession.acceptedReadingBinding?.identity?.providerId, PROVIDER_ID)
    assert.equal(persistedSession.acceptedReadingBinding?.identity?.modelId, MODEL_ALIAS)
    assert.equal(persistedSession.acceptedReadingBinding?.identity?.apiModelId, API_MODEL_ID)
    assert.ok(
        persistedSession.acceptedReadingBinding?.reading?.messageId,
        "persisted accepted binding must identify the real host assistant reading",
    )
    const epochPrefix = "ordinary-delta:v1:"
    assert.equal(persistedSession.ordinaryCounterEpoch.startsWith(epochPrefix), true)
    const epochTuple = JSON.parse(persistedSession.ordinaryCounterEpoch.slice(epochPrefix.length))
    assert.equal(Array.isArray(epochTuple), true)
    assert.equal(epochTuple.length, 7)
    const epoch = {
        providerId: epochTuple[0],
        modelIdentity: epochTuple[1],
        bodyProfileId: epochTuple[2],
        bodyAlgorithmRevision: epochTuple[3],
        bodyAssetId: epochTuple[4],
        structuralCounterId: epochTuple[5],
        localInputProfileId: epochTuple[6],
    }
    assert.equal(epoch.providerId, PROVIDER_ID)
    assert.equal(epoch.modelIdentity, `api:${API_MODEL_ID}`)
    assert.equal(epoch.bodyProfileId, "selectedCtokV5Opus")
    assert.equal(persistedSession.stats.counterEpoch, persistedSession.ordinaryCounterEpoch)
    assert.equal(persistedSession.stats.manageTokenCounter, 0)
    assert.equal(persistedSession.stats.totalManageTokens, 0)
    const modernTotals = persistedSession.stats.epochTotals?.[persistedSession.ordinaryCounterEpoch]
    assert.ok(modernTotals, "modern totals must survive in the additive epoch-tagged store")
    assert.equal(modernTotals.manageTokenCounter, 0)
    assert.equal(
        modernTotals.totalManageTokens,
        v1SelectedBoundReal,
        "for this single positive unsubsumed operation, durable modern credit equals the bound signed total (plannedTokens); the credited quantity is bound nonnegativeManagedCredit, not the pre-anchor diagnostic split",
    )
    assert.equal("postManagementBaseline" in persistedSession.contextAwareness, false)
    assert.equal("accumulationAnchor" in persistedSession, false)
    assert.equal("ordinaryCounterpart" in persistedSession, false)
    assert.equal("overflowPreservationCount" in persistedSession, false)

    const observations = (await fs.readFile(observationLog, "utf8"))
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    const bridge = observations.filter((entry) => entry.kind === "chat.params")
    assert.equal(
        bridge.length,
        5,
        "one chat.params bridge observation is required per provider call",
    )
    for (const entry of bridge) {
        assert.match(entry.assistantMessageID, /^msg_/)
        assert.equal(entry.providerID, PROVIDER_ID)
        assert.equal(entry.modelID, MODEL_ALIAS)
        assert.equal(entry.apiModelID, API_MODEL_ID)
    }
    assert.equal(
        bridge.some(
            (entry) =>
                entry.assistantMessageID ===
                persistedSession.acceptedReadingBinding.reading.messageId,
        ),
        true,
        "persisted accepted reading must be one of the processor-owned chat.params IDs",
    )
    const toolObservation = observations.find((entry) => entry.kind === "tool.execute")
    assert.ok(toolObservation)
    assert.equal(toolObservation.callID, "call_cp053_fixture_body")
    assert.ok(toolObservation.bodyLength > 40_000)

    const productionFetches = fetchRecords.filter((entry) => !entry.control)
    assert.equal(productionFetches.length, 5, "only the five scripted provider fetches may occur")
    assert.equal(
        productionFetches.every((entry) => entry.allowed),
        true,
    )
    assert.equal(
        new Set(productionFetches.map((entry) => entry.origin)).size,
        1,
        "all production fetches must use the one loopback provider origin",
    )
    assert.deepEqual(npmAddAttempts, [], "host/plugin/provider path must make zero Npm.add calls")

    const openCodeLog = path.join(requiredEnv("XDG_DATA_HOME"), "opencode", "log", "opencode.log")
    const openCodeLogText = await fs.readFile(openCodeLog, "utf8")
    const loadingPaths = openCodeLogText
        .split(/\r?\n/)
        .filter((line) => line.includes("message=loading path="))
    const escapedLoadingPaths = loadingPaths.filter(
        (line) =>
            !normalizePath(line).includes(normalizePath(runRoot)) &&
            !normalizePath(line).includes(normalizePath(projectRoot)),
    )
    assert.deepEqual(
        escapedLoadingPaths,
        [],
        "host attempted to read config outside the retained root",
    )
    const projectControlDir = path.join(projectRoot, ".opencode")
    const projectControlEntries = (await fs.readdir(projectControlDir)).sort()
    const expectedControlEntries = [
        ".gitignore",
        "node_modules",
        "package-lock.json",
        "package.json",
    ]
    assert.deepEqual(
        projectControlEntries,
        expectedControlEntries,
        "host config dependency installation changed the pre-satisfied project envelope",
    )
    assert.deepEqual(
        await fs.readdir(path.join(projectControlDir, "node_modules")),
        [],
        "host config dependency installation populated node_modules",
    )

    const evidence = {
        schema: "cp053-054-compiled-real-host-local-mock-v1",
        verdict: projectionUsesLegacyPath ? "PASS" : "FAIL",
        completedAt: new Date().toISOString(),
        scope: {
            proves: [
                "actual host processor assistant ID reaches chat.params",
                "usable provider usage establishes a persisted accepted binding",
                "exact anthropic/claude-opus-5 selects selectedCtokV5Opus",
                "compiled registered compress stages and execute-management applies through the real host processor against the named TestInstance Session bridge",
                "explicit execute reports distinct V1 selected and V3 legacy bound-real values",
                "modern estimator state is omitted while estimator-independent state persists",
                "the combined build durably writes a v7 envelope declaring journal authority",
                "only the scripted loopback provider is fetched and Npm.add remains unused",
            ],
            doesNotProve: [
                "Anthropic server-tokenizer parity",
                "production provider admission or credentials",
                "production launcher/deployment behavior",
                "production PluginInput client to Server.Default/AppRuntime session-message retrieval",
                "population-wide accuracy or agent outcomes",
                "overflow-preflight V2 behavior beyond existing source/unit controls",
            ],
        },
        identity: {
            hostHead: EXPECTED_HOST_HEAD,
            hostEnabler: HOST_ENABLER,
            productCommit: EXPECTED_PRODUCT_COMMIT,
            productTree: EXPECTED_PRODUCT_TREE,
            distIndexSha256: requiredEnv("CP053_DIST_INDEX_SHA256"),
            wasmSha256: EXPECTED_WASM_SHA256,
            wasmBytes: EXPECTED_WASM_BYTES,
        },
        isolation: {
            runRoot,
            xdg: {
                config: requiredEnv("XDG_CONFIG_HOME"),
                state: requiredEnv("XDG_STATE_HOME"),
                cache: requiredEnv("XDG_CACHE_HOME"),
                data: requiredEnv("XDG_DATA_HOME"),
            },
            fetchNegativeControlPassed,
            npmNegativeControlPassed,
            productionFetches,
            npmAddProductionCalls: npmAddAttempts.length,
            npmInstallAttemptsNeutralized: npmInstallAttempts,
            preSatisfiedDependencyEnvelope: projectControlEntries,
            hostGlobalHome: Global.Path.home,
            configLoadingPaths: loadingPaths,
            loadedExternalPluginHooks: 2,
            inProcessSessionClientBridge:
                process.env.CP053_BRIDGE_IN_PROCESS_SESSION_CLIENT === "1",
        },
        host: runtimeWitness,
        accounting: {
            profileLine,
            stageLine,
            queueLine,
            counterpartLine,
            v1SelectedBoundReal,
            v1PreAnchorDelta,
            v3LegacyBoundReal,
            difference: v1SelectedBoundReal - v3LegacyBoundReal,
            legacyPathCurrentCount,
            legacyPathBaselineCount,
            overflowProjection: {
                ordinaryCurrentCount,
                legacyCurrentCount,
                mNotEqualL: ordinaryCurrentCount !== legacyCurrentCount,
                boundGrowthCharge,
                suppressionEventsBetween,
                actualProjectionBase,
                expectedLegacyProjectionBase,
                incumbentOrdinaryProjectionBase,
                projectionUsesLegacyPath,
                projectionUsesOrdinaryPath,
                projected: Number(projectionEvent.data.projected),
                unchangedCharges,
                structuredSpyEventIndex: projectionEventIndex,
            },
        },
        persistence: {
            stateFile,
            persistedVersion: persisted.persistedVersion,
            outputRepresentationAuthority: persisted.outputRepresentationAuthority,
            acceptedReadingBinding: persistedSession.acceptedReadingBinding,
            ordinaryCounterEpoch: persistedSession.ordinaryCounterEpoch,
            epoch,
            legacyVisibleStats: {
                manageTokenCounter: persistedSession.stats.manageTokenCounter,
                totalManageTokens: persistedSession.stats.totalManageTokens,
            },
            modernTotals,
            modernTotalsExpectedFrom:
                "For this single positive unsubsumed operation, Queue executed plannedTokens equals the bound signed total; durable credit itself is bound nonnegativeManagedCredit.",
            omitted: {
                postManagementBaseline: !(
                    "postManagementBaseline" in persistedSession.contextAwareness
                ),
                accumulationAnchor: !("accumulationAnchor" in persistedSession),
                ordinaryCounterpart: !("ordinaryCounterpart" in persistedSession),
                overflowPreservationCount: !("overflowPreservationCount" in persistedSession),
            },
        },
        compatibility: {
            candidateProviderBridge:
                persistedSession.acceptedReadingBinding?.identity?.providerId === PROVIDER_ID &&
                persistedSession.acceptedReadingBinding?.identity?.modelId === MODEL_ALIAS &&
                persistedSession.acceptedReadingBinding?.identity?.apiModelId === API_MODEL_ID &&
                epoch.bodyProfileId === "selectedCtokV5Opus"
                    ? "PASS"
                    : "FAIL",
            distinction:
                "This mock proves the candidate's real-host provider bridge and v7 persistence. CP055 refusal is separately proven by Phase 4 Step 9; refusal is expected compatibility behavior, not a bridge failure.",
            externallyProvenRollbackReader: {
                result: "REFUSES_V7",
                evidence:
                    "C:/ai-work/DTD/testing/ctx-verify-cp054/phase4/evidence/09-old-reader-refusal.json",
                provedByThisMock: false,
            },
        },
        artifacts: { logFile, observationLog, stateFile },
    }
    const evidenceFile = path.join(evidenceRoot, "cp053-054-real-host-evidence.json")
    await fs.writeFile(evidenceFile, `${JSON.stringify(evidence, null, 4)}\n`, { flag: "wx" })
    console.log(
        `CP053/054 LOCAL MOCK ${evidence.verdict}: V1=${v1SelectedBoundReal} V3=${v3LegacyBoundReal} diff=${v1SelectedBoundReal - v3LegacyBoundReal}`,
    )
    console.log(
        `CP053 projection base: actual=${actualProjectionBase} expected-L=${expectedLegacyProjectionBase} incumbent-M=${incumbentOrdinaryProjectionBase}`,
    )
    console.log(
        "CP053/054 compatibility: candidate bridge=PASS; CP055 rollback reader=REFUSES_V7 (separate Step 9 evidence)",
    )
    console.log(`CP053/054 evidence: ${evidenceFile}`)
    if (!projectionUsesLegacyPath) {
        throw new Error(
            `CP053 projection-base defect reproduced: post-execute M=${ordinaryCurrentCount}, L=${legacyCurrentCount}, actual base=${actualProjectionBase}, expected L+unchanged charges=${expectedLegacyProjectionBase}`,
        )
    }
}

const childMode = process.argv.includes(CHILD_FLAG)
try {
    if (childMode) await runChild()
    else await runParent()
    if (childMode) process.exit(0)
} catch (error) {
    console.error(error instanceof Error ? (error.stack ?? error.message) : String(error))
    if (childMode) process.exit(1)
    else process.exitCode = 1
}

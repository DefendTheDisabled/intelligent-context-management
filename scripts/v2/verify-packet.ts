// Model/credential-free packet proof. This does not activate OpenCode or the plugin.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, mkdir, writeFile, readFile, readdir, cp, rename, rm } from "node:fs/promises"
import { join, dirname, resolve, relative } from "node:path"
import { tmpdir } from "node:os"
import { pathToFileURL, fileURLToPath } from "node:url"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { INACTIVE_REPORT } from "../../lib/host/v2/capability"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const source = join(root, "packet/v2")
const scratch = await mkdtemp(join(tmpdir(), "icm3-packet-proof-"))
const packet = join(scratch, "packet")
await writeFile(join(scratch, "OWNER"), "CP-ctx-074 P1 packet-only proof; no OpenCode process\n")
let server: ReturnType<typeof Bun.serve> | undefined
const checks: string[] = []
try {
    await cp(source, packet, { recursive: true })
    // CP-ctx-085 C-7: isolation from an ICM-managed shell (not a sanitized environment). A v2 agent shell
    // binds ICM_SHELL_SOURCE (with the stale ICM_SESSION_ID below, the CLI then discards its identity),
    // ICM_MESSAGE_ID (forwarded silently) and the home's live config (OPENCODE_CONFIG_DIR, read by both
    // setup probes; OPENCODE_CONFIG). Those, and every name this script sets itself, are dropped from the
    // inherited environment, without regard to letter case on Windows, before the script's own values.
    const fold = (name: string) => (process.platform === "win32" ? name.toUpperCase() : name)
    const own = {
        HOME: scratch,
        USERPROFILE: scratch,
        NODE_PATH: "",
        NODE_OPTIONS: "",
        XDG_CONFIG_HOME: join(scratch, "config"),
        XDG_DATA_HOME: join(scratch, "data"),
        XDG_STATE_HOME: join(scratch, "state"),
        XDG_CACHE_HOME: join(scratch, "cache"),
        OPENCODE_DB: join(scratch, "data", "unused-opencode.db"),
        BUN_BE_BUN: "1",
        ICM_RUNTIME: process.execPath,
        ICM_CLI: join(packet, "cli.js"),
        // Confusable v1 names: the v2 packet CLI must ignore them (CP-ctx-074 §2.5 Revision 10).
        ICM_SESSION_ID: "stale-v1-session",
        ICM_CALL_ID: "stale-v1-call",
        OPENCODE_SESSION_ID: "packet-session",
        OPENCODE_TOOL_CALL_ID: "packet-call",
    }
    const dropped = new Set(
        // BUN_OPTIONS would add flags to the probe's execArgv, and an inherited marker would read as a loaded .env.
        [...Object.keys(own), "ICM_MESSAGE_ID", "ICM_SHELL_SOURCE", "OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG", "ICM_IPC_URL", "ICM_IPC_TOKEN",
            "BUN_OPTIONS", "ICM_PACKET_DOTENV_MARKER"].map(fold),
    )
    const env: Record<string, string> = {
        ...Object.fromEntries(
            Object.entries(process.env).filter(
                (entry): entry is [string, string] => entry[1] !== undefined && !dropped.has(fold(entry[0])),
            ),
        ),
        ...own,
    }
    for (const key of [
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "XDG_STATE_HOME",
        "XDG_CACHE_HOME",
    ] as const) {
        await mkdir(env[key], { recursive: true })
    }
    const manifest = JSON.parse(await readFile(join(packet, "MANIFEST.json"), "utf8"))
    for (const entry of manifest.files) {
        const bytes = await readFile(join(packet, entry.path))
        assert.equal(bytes.length, entry.size)
        assert.equal(createHash("sha256").update(bytes).digest("hex"), entry.sha256)
        assert.equal(
            createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex"),
            entry.gitBlobId,
        )
    }
    checks.push("all manifest sizes, SHA-256 and Git blob IDs match the copied packet")
    // Review F-7: the packet is exactly what its manifest lists, for the claimed format and host pin, in
    // the documented layout. OpenCode resolves a local plugin directory without a package.json through
    // conventional root entries (host packages/plugin/src/host.ts resolve: "server", "tui", "rpc", then
    // index); a root package.json with exports would replace that route, unchecked.
    const pin = JSON.parse(await readFile(join(root, "c0-pin.json"), "utf8")).commit
    assert.equal(manifest.schema, "icm-v2-packet-v2")
    assert.equal(manifest.manifestSelfExcluded, true)
    assert.equal(manifest.hostPin, pin, "the packet was built against this checkout's C0 pin")
    const actual: string[] = []
    const inventory = async (directory: string): Promise<void> => {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
            const path = join(directory, entry.name)
            assert.equal(entry.isSymbolicLink(), false, `packet holds a link: ${path}`)
            if (entry.isDirectory()) await inventory(path)
            else actual.push(relative(packet, path).replace(/\\/g, "/"))
        }
    }
    await inventory(packet)
    assert.deepEqual(
        actual.filter((path) => path !== "MANIFEST.json").sort(),
        manifest.files.map((entry: any) => entry.path).sort(),
        "the packet holds exactly the files its manifest lists",
    )
    const rootFiles = actual.filter((path) => !path.includes("/"))
    // Reserved names compare without case: on a case-insensitive filesystem (Windows) the host's
    // lowercase lookup of package.json or a conventional entry reads `Package.json` or `Index.js` too.
    assert.equal(
        rootFiles.some((path) => path.toLowerCase() === "package.json"),
        false,
        "no root package.json, in any letter case: OpenCode resolves the packet's conventional root entries",
    )
    for (const name of ["server", "tui", "rpc", "index"])
        assert.deepEqual(
            rootFiles.filter((path) => path.split(".")[0].toLowerCase() === name),
            name === "index" ? [] : [`${name}.js`],
            `exactly one conventional root ${name} entry`,
        )
    checks.push(
        `the packet holds exactly its ${manifest.files.length} listed files (format ${manifest.schema}, host pin ${pin.slice(0, 10)}); no root package.json in any letter case; one root server.js, tui.js and rpc.js, and no index entry`,
    )
    // The host boundary (C-23): no host package source is bundled, and the one runtime host import
    // is the lazy acf-context capability. Bun marks each bundled module with its source path.
    const hostImports = new Set<string>()
    for (const entry of manifest.files.filter((file: any) => /^[^/]+\.js$/.test(file.path))) {
        const code = await readFile(join(packet, entry.path), "utf8")
        assert.equal(/\/\/ node_modules\/@opencode\//.test(code), false, `${entry.path} bundles host package source`)
        for (const match of code.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)"(@opencode\/[^"]+)"/g)) {
            hostImports.add(match[1])
        }
    }
    assert.match(await readFile(join(packet, "server.js"), "utf8"), /\/\/ node_modules\/zod\//, "the module-path marker is present for a bundled package")
    assert.deepEqual([...hostImports], ["@opencode/plugin/promise/acf-context"])
    checks.push("bundles carry no host package source; the only runtime host import is @opencode/plugin/promise/acf-context")
    const counterCode = `import {createRequire} from "node:module";
        import {relative,isAbsolute} from "node:path";
        const url=${JSON.stringify(pathToFileURL(join(packet, "server.js")).href)};
        const resolutions=["gpt-tokenizer/package.json","@anthropic-ai/tokenizer","tiktoken/lite"].map(name=>createRequire(url).resolve(name));
        for(const resolved of resolutions){const rel=relative(${JSON.stringify(packet)},resolved);
            if(rel.startsWith("..")||isAbsolute(rel)) throw Error("source fallback");}
        const {loadO200kBodyCounter,loadClaudeUtokV5OpusCounter}=await import(url);
        const counter=await loadO200kBodyCounter();
        if(counter.profileId!=="o200kBaseLiteral"||counter.count("<|endoftext|>")!==7) throw Error("counter qualification");
        const claude=await loadClaudeUtokV5OpusCounter();
        if(claude.profileId!=="claudeUtokV5Opus"||claude.count("hello")<=0) throw Error("WASM asset lookup");
        console.log(JSON.stringify({resolutions,profile:counter.profileId,count:7,claudeProfile:claude.profileId}));`
    async function counter() {
        const child = Bun.spawn([process.execPath, "-e", counterCode], {
            cwd: scratch,
            env,
            stdout: "pipe",
            stderr: "pipe",
            windowsHide: true,
        })
        const stdout = new Response(child.stdout).text(),
            stderr = new Response(child.stderr).text()
        return { code: await child.exited, stdout: await stdout, stderr: await stderr }
    }
    const positive = await counter()
    assert.equal(positive.code, 0, positive.stderr)
    checks.push(
        "fresh packet-only o200k and Claude WASM preparation/counting passed; all three runtime packages resolve inside packet",
    )
    await rename(join(packet, "node_modules"), join(packet, "unresolvable-dependencies"))
    const negative = await counter()
    assert.notEqual(negative.code, 0)
    checks.push(
        "confusable packet without its dependency metadata failed in a fresh process; no checkout fallback",
    )
    await rename(join(packet, "unresolvable-dependencies"), join(packet, "node_modules"))
    let request: any
    server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: async (incoming) => {
            assert.equal(incoming.headers.get("authorization"), "Bearer packet-only-test")
            request = await incoming.json()
            return Response.json({ success: true, message: "packet-only-cli" })
        },
    })
    Object.assign(env, { ICM_IPC_URL: server.url.toString(), ICM_IPC_TOKEN: "packet-only-test" })
    const shim = join(packet, "bin", process.platform === "win32" ? "icm-cmd.cmd" : "icm-cmd")
    const command = process.platform === "win32" ? (process.env.ComSpec ?? "cmd.exe") : shim
    const args =
        process.platform === "win32"
            ? ["/d", "/s", "/c", `""${shim}" context-status"`]
            : ["context-status"]
    const cli = spawn(command, args, {
        cwd: scratch,
        env,
        windowsVerbatimArguments: process.platform === "win32",
        windowsHide: true,
    })
    let stdout = "",
        stderr = ""
    cli.stdout.on("data", (data) => {
        stdout += data
    })
    cli.stderr.on("data", (data) => {
        stderr += data
    })
    const code = await new Promise((yes, no) => {
        cli.on("error", no)
        cli.on("close", yes)
    })
    assert.equal(code, 0, stderr)
    assert.match(stdout, /packet-only-cli/)
    assert.equal(request.sessionId, "packet-session")
    assert.equal(request.invokerCallId, "packet-call")
    // CP-ctx-085 C-7: nothing from a managed shell's invocation reaches the stub.
    assert.equal("messageID" in request, false, `no inherited message ID: ${JSON.stringify(request)}`)
    assert.equal("shellSource" in request, false, `no inherited shell source: ${JSON.stringify(request)}`)
    checks.push(
        "packet's native platform shim and CLI ran against an owned loopback stub, v2 IDs forwarded, no inherited message ID or shell source",
    )
    // `icm-cmd version` through the same shim, from the copied packet: it must report its own manifest.
    const versionArgs =
        process.platform === "win32" ? ["/d", "/s", "/c", `""${shim}" version"`] : ["version"]
    const versionRun = spawnSync(command, versionArgs, {
        cwd: scratch,
        env,
        encoding: "utf8",
        windowsVerbatimArguments: process.platform === "win32",
        windowsHide: true,
    })
    assert.equal(versionRun.status, 0, versionRun.stderr)
    const versionLines = versionRun.stdout
        .trim()
        .split(/\r?\n/)
    assert.deepEqual(versionLines.slice(0, 2), [
        `Intelligent Context Management ${manifest.version}`,
        `Packet built from commit ${manifest.sourceCommit}${manifest.sourceDirty === true ? ", with uncommitted changes" : ""}`,
    ])
    assert.ok(versionLines[2]?.startsWith(`Host pin ${manifest.hostPin}: `), versionLines.join("\n"))
    checks.push("the copied packet's icm-cmd version reports the version, source commit and host pin of its own MANIFEST.json")
    // The folder an agent runs icm-cmd in supplies no .env or bunfig.toml to the CLI, and an environment
    // proxy never receives its credentialed request. Marker files only, created here; no real .env is read.
    assert.equal(await readFile(join(packet, "bunfig.toml"), "utf8"), "", "the packet ships an empty bunfig.toml")
    const project = join(scratch, "project with markers")
    await mkdir(project)
    let proxied = 0
    const proxy = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () => {
            proxied++
            return new Response("proxied", { status: 502 })
        },
    })
    try {
        const proxyUrl = `http://127.0.0.1:${proxy.port}`
        // No inherited proxy settings: a NO_PROXY from the calling shell would make the control vacuous.
        const bare = Object.fromEntries(Object.entries(env).filter(([name]) => !/^(https?_proxy|all_proxy|no_proxy)$/i.test(name)))
        await writeFile(join(project, ".env"), `HTTP_PROXY=${proxyUrl}\nhttp_proxy=${proxyUrl}\nICM_PACKET_DOTENV_MARKER=1\n`)
        await writeFile(join(project, "preload-marker.mjs"), 'console.log("ICM-PACKET-PRELOAD-RAN")\n')
        await writeFile(join(project, "bunfig.toml"), 'preload = ["./preload-marker.mjs"]\n')
        const collect = (child: ReturnType<typeof spawn>) =>
            new Promise<{ code: number | null; out: string; err: string }>((yes, no) => {
                let out = "",
                    err = ""
                child.stdout!.on("data", (data) => (out += data))
                child.stderr!.on("data", (data) => (err += data))
                child.on("error", no)
                child.on("close", (code) => yes({ code, out, err }))
            })
        // CONTROL: Bun run plainly in that folder runs the preload, loads the .env and sends a plain
        // request to the fake proxy, so the zeros below are the shim's flags and the CLI's transport.
        const control = await collect(
            spawn(
                process.execPath,
                ["-e", `fetch(${JSON.stringify(`http://127.0.0.1:${server!.port}/command`)}).catch(() => {}); console.log("marker=" + (process.env.ICM_PACKET_DOTENV_MARKER ?? ""))`],
                { cwd: project, env: bare, windowsHide: true },
            ),
        )
        assert.equal(control.code, 0, control.err)
        assert.match(control.out, /ICM-PACKET-PRELOAD-RAN/)
        assert.match(control.out, /marker=1/)
        assert.equal(proxied, 1, "control: the fake proxy receives a plain request")
        proxied = 0
        request = undefined
        const marked = await collect(
            spawn(command, args, {
                cwd: project,
                env: { ...bare, HTTP_PROXY: proxyUrl, http_proxy: proxyUrl },
                windowsVerbatimArguments: process.platform === "win32",
                windowsHide: true,
            }),
        )
        assert.equal(marked.code, 0, marked.err)
        assert.match(marked.out, /packet-only-cli/)
        assert.doesNotMatch(marked.out, /ICM-PACKET-PRELOAD-RAN/)
        assert.equal(request?.sessionId, "packet-session", "the stub received the request directly")
        assert.equal(proxied, 0, "the proxy received nothing")
        // The shim's startup flags, each observed on its own: the CLI's transport bypasses a proxy by
        // itself, so the request above does not show --no-env-file. A probe in the copied packet folder
        // stands in for cli.js, so the shim's --config still names the packet's bunfig.toml, and it
        // reports the .env marker and its own process.execArgv. The control above loaded that marker.
        const probe = join(packet, "flag-probe.mjs")
        await writeFile(
            probe,
            'console.log("ICM-FLAG-PROBE " + JSON.stringify({ execArgv: process.execArgv, marker: process.env.ICM_PACKET_DOTENV_MARKER ?? null }))\n',
        )
        try {
            const probed = await collect(
                spawn(command, args, {
                    cwd: project,
                    env: { ...bare, ICM_CLI: probe },
                    windowsVerbatimArguments: process.platform === "win32",
                    windowsHide: true,
                }),
            )
            assert.equal(probed.code, 0, probed.err)
            assert.doesNotMatch(probed.out, /ICM-PACKET-PRELOAD-RAN/)
            const line = probed.out.split(/\r?\n/).find((text) => text.startsWith("ICM-FLAG-PROBE "))
            assert.ok(line, `the probe ran through the shim: ${probed.out}`)
            const seen = JSON.parse(line.slice("ICM-FLAG-PROBE ".length)) as { execArgv: string[]; marker: string | null }
            assert.equal(seen.marker, null, "--no-env-file: the folder's .env was not loaded")
            const same = (a: string) => (process.platform === "win32" ? a.toLowerCase() : a)
            assert.deepEqual(
                seen.execArgv.map(same),
                ["--no-env-file", "--no-install", `--config=${join(packet, "bunfig.toml")}`].map(same),
                "the shim starts Bun with exactly its three flags",
            )
        } finally {
            await rm(probe, { force: true })
        }
    } finally {
        proxy.stop(true)
    }
    checks.push(
        "from a folder whose .env names a proxy and whose bunfig.toml preloads a marker, with HTTP_PROXY set too, the packet's shim ran the CLI without the preload and its request reached the loopback stub, not the proxy (controls: plain Bun there ran the preload, loaded the .env and reached the proxy)",
    )
    checks.push(
        "a probe run through the packet's shim from that folder saw no .env marker, no preload, and exactly --no-env-file, --no-install and --config=<packet>/bunfig.toml as Bun's flags",
    )
    // A stock host and the packed ACF host, on the packed server.js (C-23). The host's plugin
    // package is read at the C0 pin and packed as the host's pack step does
    // (packages/script/src/pack.ts): TypeScript exports point at dist JavaScript, and null or
    // workspace-only exports resolve nothing.
    const hostRepo = process.env.ICM_HOST_REPO
    assert.ok(hostRepo, "Set ICM_HOST_REPO to the OpenCode host repository; the packed-host check reads its plugin package at the C0 pin")
    const show = (path: string) => execFileSync("git", ["-C", hostRepo, "show", `${pin}:${path}`], { encoding: "utf8", windowsHide: true })
    const hostPackage = JSON.parse(show("packages/plugin/package.json"))
    const workspaceOnly: string[] = JSON.parse(/workspaceOnly:\s*(\[[^\]]*\])/.exec(show("packages/plugin/script/pack.ts"))![1])
    const packedExports = Object.fromEntries(
        Object.entries(hostPackage.exports as Record<string, string | null>).map(([key, value]) =>
            value === null || workspaceOnly.includes(key)
                ? [key, null]
                : /\.tsx?$/.test(value)
                  ? [key, { import: value.replace("./src/", "./dist/").replace(/\.tsx?$/, ".js") }]
                  : [key, value],
        ),
    )
    const hostPlugin = join(scratch, "node_modules", "@opencode", "plugin")
    await mkdir(join(hostPlugin, "dist", "promise"), { recursive: true })
    await writeFile(
        join(hostPlugin, "package.json"),
        JSON.stringify({ name: hostPackage.name, version: hostPackage.version, type: "module", exports: packedExports }),
    )
    const probeCode = (arm: string) => `const { default: plugin } = await import(${JSON.stringify(pathToFileURL(join(packet, "server.js")).href)});
        const warnings = []; console.warn = (message) => warnings.push(String(message));
        let registered = 0, rpcCalls = 0, rpcLive = 0, hookAttempts = 0; const rpcDefinitions = [];
        // Review F-9: count every registration and its disposal, so a retained one is measured, not assumed.
        const base = { location: { directory: ${JSON.stringify(scratch)} },
            rpc: { register: async (definition) => { rpcCalls++; rpcLive++; rpcDefinitions.push(JSON.stringify(definition)); let open = true;
                return { events: { emit: async () => {} }, dispose: async () => { if (open) { open = false; rpcLive-- } } } } },
            tool: { transform: () => { hookAttempts++; throw new Error("no tools") } },
            session: { hook: () => { hookAttempts++; throw new Error("no session hooks") } },
            shell: { hook: () => { hookAttempts++; throw new Error("no shell hook") } } };
        if (${JSON.stringify(arm)} === "stock") {
            const cleanup = await plugin.setup(base); await cleanup();
            console.log(JSON.stringify({ warnings, registered, rpcCalls, rpcLive, hookAttempts, rpcDefinitions }));
        } else {
            let error;
            try {
                const cleanup = await plugin.setup({ ...base, context: { register: async () => {
                    registered++; return { dispose: async () => {} } } } });
                await cleanup?.();
            } catch (caught) { error = { code: caught?.code, message: String(caught?.message ?? caught).slice(0, 300) } }
            console.log(JSON.stringify({ reached: globalThis.__icmPackedCapability === true, registered, error }));
        }`
    async function probe(arm: string) {
        return run(probeCode(arm))
    }
    async function run(script: string) {
        const child = Bun.spawn([process.execPath, "-e", script], { cwd: scratch, env, stdout: "pipe", stderr: "pipe", windowsHide: true })
        const stdout = new Response(child.stdout).text(),
            stderr = new Response(child.stderr).text()
        const code = await child.exited
        assert.equal(code, 0, await stderr)
        return JSON.parse((await stdout).trim().split("\n").at(-1)!)
    }
    const missing = /ERR_MODULE_NOT_FOUND|ERR_PACKAGE_PATH_NOT_EXPORTED|Cannot find module/
    const stock = await probe("stock")
    // The one legitimate registration is the report's temporary RPC carrier, disposed before setup returns.
    const { rpcDefinitions, ...census } = stock
    assert.deepEqual(census, { warnings: [INACTIVE_REPORT], registered: 0, rpcCalls: 1, rpcLive: 0, hookAttempts: 0 })
    checks.push(
        "stock host (no context subsystem): the packed server reports ICM inactive; its only registration, the report's RPC carrier, is disposed, and it attempts no tool, session or shell hook",
    )
    // Review F-8: the packed TUI and RPC entries load in a fresh process, and the server, TUI and RPC
    // entries carry one RPC definition. The TUI subscribes, shows its own Location's events and disposes.
    const entry = (name: string) => JSON.stringify(pathToFileURL(join(packet, name)).href)
    const tuiCode = `const rpcModule = await import(${entry("rpc.js")}); const tui = (await import(${entry("tui.js")})).default;
        const directory = ${JSON.stringify(scratch)}; const shown = [], alerts = [], offs = []; const handlers = new Map(); let definition;
        const dispose = tui.setup({ location: { directory },
            client: { rpc(value) { definition = value; return { events: { on(name, handler) { handlers.set(name, handler); return () => offs.push(name) } } } } },
            ui: { toast: { show(input) { shown.push(input.message) } }, dialog: { alert: async (input) => { alerts.push(input.message) } } } });
        handlers.get("toast")({ data: { directory, sessionID: "s", message: "toast here", variant: "warning" } });
        handlers.get("toast")({ data: { directory: directory + "-other", sessionID: "s", message: "toast elsewhere" } });
        handlers.get("report")({ data: { directory, sessionID: "s", text: "notice here", kind: "notice" } });
        handlers.get("report")({ data: { directory, sessionID: "s", text: "command here", kind: "command" } });
        await Promise.resolve(); dispose();
        console.log(JSON.stringify({ id: tui.id, rpcId: rpcModule.default.id, sameExport: rpcModule.default === rpcModule.ICM_RPC,
            rpc: JSON.stringify(rpcModule.default), tuiDefinition: JSON.stringify(definition), subscribed: [...handlers.keys()].sort(),
            shown, alerts, offs: offs.sort() }));`
    const tui = await run(tuiCode)
    assert.deepEqual(
        { id: tui.id, rpcId: tui.rpcId, sameExport: tui.sameExport, subscribed: tui.subscribed, shown: tui.shown, alerts: tui.alerts, offs: tui.offs },
        { id: "icm", rpcId: "icm", sameExport: true, subscribed: ["report", "toast"], shown: ["toast here", "notice here"], alerts: ["command here"], offs: ["report", "toast"] },
    )
    assert.equal(tui.tuiDefinition, tui.rpc, "the TUI subscribes with the RPC entry's definition")
    assert.deepEqual(rpcDefinitions, [tui.rpc], "the server registers the RPC entry's definition")
    checks.push(
        "packed tui.js and rpc.js load in a fresh process; server, TUI and RPC entries carry one RPC definition; the TUI shows its Location's toast, notice and command events, ignores another's, and unsubscribes on disposal",
    )
    const absent = await probe("acf")
    assert.equal(absent.reached, false)
    assert.ok(absent.error && missing.test(`${absent.error.code} ${absent.error.message}`), JSON.stringify(absent))
    await writeFile(
        join(hostPlugin, "dist", "promise", "acf-context.js"),
        "globalThis.__icmPackedCapability = true\nexport const lineage = () => undefined\nexport const applies = () => false\nexport const contains = () => false\n",
    )
    const packed = await probe("acf")
    assert.equal(packed.reached, true, JSON.stringify(packed))
    assert.ok(!packed.error || !missing.test(`${packed.error.code} ${packed.error.message}`), JSON.stringify(packed))
    checks.push(
        `packed ACF host (plugin package at ${pin.slice(0, 10)}, packed exports): the bare acf-context import resolves to dist/promise/acf-context.js; without that file it fails as missing`,
    )
    await writeFile(
        join(root, "packet/verification.json"),
        JSON.stringify(
            { checks, counter: JSON.parse(positive.stdout), sourceCommit: manifest.sourceCommit, sourceDirty: manifest.sourceDirty, liveOpenCode: false, providerCalls: 0 },
            null,
            2,
        ) + "\n",
    )
    console.log(JSON.stringify({ passed: checks.length, checks }))
} finally {
    server?.stop(true)
    // All children were awaited. Scratch contains only this generated proof, no producing store.
    await rm(scratch, { recursive: true, force: true })
}

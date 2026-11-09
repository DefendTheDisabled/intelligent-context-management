// Model/credential-free packet proof. This does not activate OpenCode or the plugin.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, mkdir, writeFile, readFile, cp, rename, rm } from "node:fs/promises"
import { join, dirname, resolve } from "node:path"
import { tmpdir } from "node:os"
import { pathToFileURL, fileURLToPath } from "node:url"
import { execFileSync, spawn } from "node:child_process"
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
    const env = {
        ...process.env,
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
    checks.push(
        "packet's native platform shim and CLI ran against an owned loopback stub, v2 IDs forwarded",
    )
    // A stock host and the packed ACF host, on the packed server.js (C-23). The host's plugin
    // package is read at the C0 pin and packed as the host's pack step does
    // (packages/script/src/pack.ts): TypeScript exports point at dist JavaScript, and null or
    // workspace-only exports resolve nothing.
    const hostRepo = process.env.ICM_HOST_REPO
    assert.ok(hostRepo, "Set ICM_HOST_REPO to the OpenCode host repository; the packed-host check reads its plugin package at the C0 pin")
    const pin = JSON.parse(await readFile(join(root, "c0-pin.json"), "utf8")).commit
    const show = (path: string) => execFileSync("git", ["-C", hostRepo, "show", `${pin}:${path}`], { encoding: "utf8" })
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
        let registered = 0;
        const base = { location: { directory: ${JSON.stringify(scratch)} },
            rpc: { register: async () => ({ events: { emit: async () => {} }, dispose: async () => {} }) },
            tool: { transform: () => { throw new Error("no tools") } },
            session: { hook: () => { throw new Error("no session hooks") } },
            shell: { hook: () => { throw new Error("no shell hook") } } };
        if (${JSON.stringify(arm)} === "stock") {
            const cleanup = await plugin.setup(base); await cleanup();
            console.log(JSON.stringify({ warnings, registered }));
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
        const child = Bun.spawn([process.execPath, "-e", probeCode(arm)], { cwd: scratch, env, stdout: "pipe", stderr: "pipe" })
        const stdout = new Response(child.stdout).text(),
            stderr = new Response(child.stderr).text()
        const code = await child.exited
        assert.equal(code, 0, await stderr)
        return JSON.parse((await stdout).trim().split("\n").at(-1)!)
    }
    const missing = /ERR_MODULE_NOT_FOUND|ERR_PACKAGE_PATH_NOT_EXPORTED|Cannot find module/
    const stock = await probe("stock")
    assert.deepEqual(stock, { warnings: [INACTIVE_REPORT], registered: 0 })
    checks.push("stock host (no context subsystem): the packed server reports ICM inactive and registers nothing")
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
            { checks, counter: JSON.parse(positive.stdout), liveOpenCode: false, providerCalls: 0 },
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

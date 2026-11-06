import assert from "node:assert/strict"
import { test } from "node:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, copyFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"
import * as publicRuntime from "@opencode/plugin/promise/acf-context"
import { lineage, applies } from "../.c0/packages/core/src/acf/context/present"
import { contains } from "../.c0/packages/core/src/acf/context/intervals"
import { loadContextRuntime, INACTIVE_REPORT } from "../lib/host/v2/capability"

test("A-2/A-3 public runtime alias is Core's exact shared function objects", async () => {
    const loaded = await loadContextRuntime()
    for (const [name, expected] of Object.entries({ lineage, applies, contains })) {
        assert.strictEqual(publicRuntime[name as keyof typeof loaded], expected)
        assert.strictEqual(loaded[name as keyof typeof loaded], expected)
    }
    assert.equal(loaded.contains([{ lo: 1, hi: 2 }], 2), true)
    assert.equal(loaded.contains([{ lo: 1, hi: 2 }], 3), false)
})

test("A-1 runtime validation rejects missing function exports and preserves the cause if disposal fails", (t) => {
    const root = mkdtempSync(join(tmpdir(), "icm-runtime-shape-"))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    for (const variant of ["valid", "lineage", "applies", "contains", "dispose-error"]) {
        const module = join(root, `${variant}.mjs`)
        writeFileSync(
            module,
            ["lineage", "applies", "contains"]
                .map(
                    (name) =>
                        `export const ${name} = ${name === variant || (variant === "dispose-error" && name === "lineage") ? "undefined" : "() => true"};`,
                )
                .join("\n"),
        )
        const script = `
            import assert from "node:assert/strict";
            // Production registration (necessity N5 retired activateFoundation): owner.register
            // imports the runtime after Core's handshake and disposes the handle when it fails.
            const { createIcmV2Owner } = await import(${JSON.stringify(new URL("../lib/host/v2/owner.ts", import.meta.url).href)});
            const { defaultConfig, deepCloneConfig } = await import(${JSON.stringify(new URL("../lib/config.ts", import.meta.url).href)});
            let disposed = 0;
            const context = { register: async () => ({ dispose: async () => {
                disposed++;
                if (${variant === "dispose-error"}) throw new Error("dispose sentinel must not replace runtime cause");
            } }) };
            const owner = createIcmV2Owner({ context }, { config: deepCloneConfig(defaultConfig), reader: {},
                isSubagent: async () => false, enrollmentReady: () => true,
                hooks: { preRender: async () => {}, project: async () => ({ figure: 0, overTrigger: false }),
                    floor: async () => ({}), prepared: async () => {} },
                invalidatePlaceholders() {}, queueDropped() {}, log() {} });
            const pending = owner.register();
            if (${variant === "valid"}) {
                const registration = await pending;
                assert.ok(registration);
                await registration.dispose();
            } else {
                await assert.rejects(pending, (error) => error.name === "IcmContextRuntimeUnavailable" && /export.*functions/.test(error.message));
            }
            assert.equal(disposed, 1);
        `
        const child = spawnSync(
            process.execPath,
            [
                "--import",
                "tsx",
                "--import",
                new URL("./xdg-isolate.mjs", import.meta.url).href,
                "--input-type=module",
                "-e",
                script,
            ],
            {
                cwd: fileURLToPath(new URL("../", import.meta.url)),
                env: {
                    ...process.env,
                    ICM_TEST_NO_C0_ALIAS: "0",
                    ICM_TEST_CONTEXT_RUNTIME_MODULE: pathToFileURL(module).href,
                },
                encoding: "utf8",
                timeout: 30000,
            },
        )
        assert.ifError(child.error)
        assert.equal(child.status, 0, `${variant}: ${child.stdout}${child.stderr}`)
    }
})

test("A-1 packet: a missing external host module loads inactive, with a supported-host countercontrol", async (t) => {
    const root = mkdtempSync(join(tmpdir(), "icm-v21-packet-"))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    mkdirSync(join(root, ".opencode"))
    copyFileSync(
        new URL("../lib/accounting/qualified-inventory.json", import.meta.url),
        join(root, "qualified-inventory.json"),
    )
    // Source-packet boundary test, not qualification of a packed host SDK. Keep
    // the same external import as scripts/v2/build.ts. Dependencies resolve from
    // the installed stock host; the child has NO C0 alias or tsx type mapping.
    const bundle = await build({
        entryPoints: [fileURLToPath(new URL("../server.ts", import.meta.url))],
        bundle: true,
        write: false,
        metafile: true,
        format: "esm",
        platform: "node",
        target: "node24",
        // This checks the packet boundary, not dependency bundling/packaging.
        packages: "external",
        external: ["@opencode/plugin", "@opencode/plugin/*"],
    })
    assert.equal(
        Object.keys(bundle.metafile!.inputs).some((path) => /[\\/]\.c0[\\/]/.test(path)),
        false,
    )
    const code = bundle.outputFiles[0].text
    assert.ok(
        code.includes('import("@opencode/plugin/promise/acf-context")'),
        "host import stays external and lazy",
    )
    const entry = join(root, "server.mjs")
    writeFileSync(entry, code)
    const script = `
        import assert from "node:assert/strict";
        const missing = (error) => /ERR_MODULE_NOT_FOUND|ERR_PACKAGE_PATH_NOT_EXPORTED/.test(error.code);
        await assert.rejects(import("@opencode/plugin/promise/acf-context"), missing);
        const { default: plugin } = await import(${JSON.stringify(pathToFileURL(entry).href)});
        const warnings = [], events = [];
        console.warn = (message) => warnings.push(message);
        let active = 0, disposed = 0, registrations = 0;
        const context = {
            location: { directory: ${JSON.stringify(root)} },
            rpc: { register: async () => { active++; return {
                events: { emit: async (...args) => events.push(args) },
                dispose: async () => { active--; }
            }; } },
            tool: { transform: () => assert.fail("no tools on inactive host") },
            session: { hook: () => assert.fail("no hooks on inactive host") },
            shell: { hook: () => assert.fail("no shell hook on inactive host") }
        };
        for (const mode of ["missing", "incompatible"]) {
            const ctx = { ...context };
            if (mode === "incompatible") ctx.context = { register: async () => {
                throw { _tag: "ContextApiIncompatible" };
            } };
            const cleanup = await plugin.setup(ctx);
            await cleanup();
            assert.equal(active, 0);
        }
        assert.deepEqual(warnings, [${JSON.stringify(INACTIVE_REPORT)}, ${JSON.stringify(INACTIVE_REPORT)}]);
        assert.equal(events.length, 2);
        // Same bundle, same absent module, but an accepted capability MUST reach
        // the external import. This distinguishes the inactive path from a dead loader.
        await assert.rejects(plugin.setup({ ...context, context: { register: async () => {
            registrations++; return { dispose: async () => { disposed++; } };
        } } }), missing);
        assert.equal(registrations, 1);
        assert.equal(disposed, 1, "failed runtime activation releases its accepted registration");
        assert.equal(active, 0);
        console.log("packet inactive twice; accepted capability reaches missing module and disposes");
    `
    const child = spawnSync(
        process.execPath,
        [
            "--import",
            new URL("./xdg-isolate.mjs", import.meta.url).href,
            "--input-type=module",
            "-e",
            script,
        ],
        {
            cwd: root,
            env: {
                ...process.env,
                ICM_TEST_NO_C0_ALIAS: "1",
                ICM_TEST_PACKET_HOST: new URL("../package.json", import.meta.url).href,
            },
            encoding: "utf8",
            timeout: 30000,
        },
    )
    assert.ifError(child.error)
    assert.equal(child.status, 0, child.stdout + child.stderr)
    assert.match(child.stdout, /packet inactive twice/)
})

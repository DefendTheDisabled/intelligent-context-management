import assert from "node:assert/strict"
import { test } from "node:test"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { createS14Fixture } from "./instruments/icm3-s14-fixture"
import type { LLMRequest, Message } from "@opencode/ai/effect"
import { verifyC0Export } from "../scripts/c0-export.mjs"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { sessionRows } from "./host-v2-c0-sessions"
import { fakeAdapter } from "../.c0/packages/core/test/acf/context/fake-adapter"
import {
    facts,
    fixtureRows,
    runContracts,
    SESSION,
} from "../.c0/packages/core/test/acf/context/suite"
import { runControls } from "../.c0/packages/core/test/acf/context/controls"
import { CONTEXT_API_VERSION } from "../.c0/packages/plugin/src/promise/acf-context"
import type {
    ProjectInput,
    Sources,
    View,
    RegisterInput,
    Boundary,
    Population,
    SeqInterval,
    PreparedInput,
    ContextDomain,
} from "../.c0/packages/plugin/src/promise/acf-context"
import {
    FOUNDATION_OWNER,
    ICM_CONTEXT_API_VERSION,
    INACTIVE_REPORT,
    inactiveRegistrationReport,
} from "../lib/host/v2/capability"
import {
    createIcmV2State,
    decodeIcmV2State,
    encodeIcmV2State,
    ICM_STATE_SCHEMA,
} from "../lib/host/v2/state"
import type {
    IcmV2Boundary,
    IcmV2Population,
    IcmV2PreparedPopulation,
} from "../lib/host/v2/session-state"
import plugin from "../server"
import {
    getConfig,
    getInvalidConfigKeys,
    validateConfigTypes,
    type ConfigInput,
} from "../lib/config"

type IsAny<T> = 0 extends 1 & T ? true : false
type Equal<A, B> =
    (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type SourceKey = Sources extends ReadonlyMap<infer Key, unknown> ? Key : never
const noAny: [IsAny<ProjectInput["request"]>, IsAny<SourceKey>, IsAny<View["revision"]>] = [
    false,
    false,
    false,
]
const anyControl: IsAny<any> = true
// @ts-expect-error The confusable concrete revision is not any.
const revisionControl: IsAny<View["revision"]> = true
const registrationTypecheck: RegisterInput = FOUNDATION_OWNER
const exactRequest: Equal<ProjectInput["request"], LLMRequest> = true
const exactSourceKey: Equal<SourceKey, Message> = true
const exactSharedShapes: [
    Equal<IcmV2Boundary, Boundary>,
    Equal<IcmV2Population, Population>,
    Equal<IcmV2PreparedPopulation["intervals"][number], SeqInterval>,
    Equal<
        IcmV2PreparedPopulation,
        Pick<PreparedInput, "assistantMessageID" | "boundary" | "population" | "intervals">
    >,
] = [true, true, true, true]

// Compile-only R-S2 controls; never call the invalid reads at runtime.
function presentedReadTypes(domain: ContextDomain) {
    void domain.view(SESSION, { presented: true, boundary: "latest" })
    void domain.bodies(SESSION, undefined, { presented: true, boundary: "latest" })
    // @ts-expect-error Presented view requires its named boundary.
    void domain.view(SESSION, { presented: true })
    // @ts-expect-error Presented bodies require their named boundary too.
    void domain.bodies(SESSION, undefined, { presented: true })
}

void [
    noAny,
    anyControl,
    revisionControl,
    registrationTypecheck,
    exactRequest,
    exactSourceKey,
    exactSharedShapes,
    presentedReadTypes,
]

test("C0 smoke: construct exported fake, register trivial owner and read a view", async () => {
    assert.equal(ICM_CONTEXT_API_VERSION, CONTEXT_API_VERSION)
    const core = createFake(
        sessionRows((row) => row.seq <= 25),
        { sessionID: SESSION },
    )
    const registration = await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true })
    await core.drive.enroll(facts())
    const view = await core.domain.view(SESSION, { presented: false, bodies: true })
    assert.equal(view.owner, "icm")
    assert.ok(view.rows.length > 0)
    const state = createIcmV2State()
    state.importedCompanions = [2, 4, 6]
    assert.equal(
        (
            await core.domain.commit(SESSION, {
                base: view.revision,
                author: { kind: "operator" },
                records: [],
                state: encodeIcmV2State(state),
            })
        ).ok,
        true,
    )
    const cold = createFake([], { sessionID: SESSION, snapshot: core.drive.snapshot() })
    assert.deepEqual(
        decodeIcmV2State((await cold.domain.view(SESSION, { presented: false })).state),
        state,
    )
    await registration.dispose()
})

test("C0 exported contract suite and calibrated controls under Node/tsx", async () => {
    const root = fileURLToPath(new URL("../.c0/", import.meta.url))
    const manifest = JSON.parse(
        readFileSync(join(root, "packages/core/test/acf/context/manifest.json"), "utf8"),
    )
    const expected = JSON.parse(readFileSync(join(root, "RESULTS.json"), "utf8"))
    const fixtureCount = manifest.paths
        .filter((path: string) => path.endsWith(".json"))
        .reduce((sum: number, path: string) => {
            const fixture = JSON.parse(readFileSync(join(root, path), "utf8"))
            return sum + (Array.isArray(fixture.cases) ? fixture.cases.length : 0)
        }, 0)
    const result = await runContracts(fakeAdapter())
    assert.equal(result.fixtures, fixtureCount)
    assert.equal(result.fixtures, expected.scenarios)
    assert.equal(result.decodedRows, expected.decoded_rows)
    assert.equal(result.rejectionCodes.length, expected.rejection_codes)
    assert.equal((await runControls()).length, expected.controls)
})

test("C0 export manifest hashes exact LF bytes", () => {
    const root = fileURLToPath(new URL("../.c0/", import.meta.url))
    const c0Pin = JSON.parse(readFileSync(new URL("../c0-pin.json", import.meta.url), "utf8"))
    const manifest = JSON.parse(readFileSync(join(root, "SHA256.json"), "utf8"))
    assert.equal(manifest.pin, c0Pin.commit)
    const { manifest: exported, files } = verifyC0Export(root, c0Pin.manifestSha256)
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
    assert.equal(exported.effect, pkg.devDependencies.effect)
    assert.equal(exported.schema.version, pkg.devDependencies["@opencode/schema"])
    assert.equal(manifest.files.length, exported.paths.length)
    assert.deepEqual(manifest.files, files)
    assert.equal(
        exported.paths.some((path: string) => path.startsWith("packages/ai/")),
        false,
    )
    assert.deepEqual(JSON.parse(readFileSync(join(root, "RESULTS.json"), "utf8")), c0Pin.results)
    for (const dependency of exported.typecheck) {
        const installed = JSON.parse(
            readFileSync(
                new URL(`../node_modules/${dependency.name}/package.json`, import.meta.url),
                "utf8",
            ),
        )
        assert.equal(installed.version, dependency.version, dependency.name)
    }
    for (const file of manifest.files) {
        const bytes = readFileSync(join(root, file.path))
        assert.equal(createHash("sha256").update(bytes).digest("hex"), file.sha256, file.path)
        assert.equal(bytes.includes(Buffer.from("\r\n")), false, file.path)
    }
    const bytes = readFileSync(join(root, manifest.files[0].path))
    assert.notEqual(
        createHash("sha256")
            .update(Buffer.concat([bytes, Buffer.from("confusable mutation")]))
            .digest("hex"),
        manifest.files[0].sha256,
    )
})

// Necessity N5: activateFoundation had no production caller. Activation registers through
// owner.register and maps a refusal with inactiveRegistrationReport (activation-services); an
// absent subsystem is host-v2-activation's "absent/incompatible Core registers none".
test("capability: an incompatible API maps to the one inactive report and registers no owner", async () => {
    const incompatible = createFake([], { sessionID: SESSION })
    const error = await incompatible.domain.register({ ...FOUNDATION_OWNER, api: CONTEXT_API_VERSION + 1 })
        .then(() => assert.fail("an incompatible API must be refused"), (cause: unknown) => cause)
    assert.equal(inactiveRegistrationReport(error), INACTIVE_REPORT)
    assert.equal(await incompatible.drive.enroll(facts()), false, "no owner was retained")
    assert.equal(inactiveRegistrationReport(new Error("ordinary failure")), undefined, "a defect is not inactivity")
    const core = createFake([], { sessionID: SESSION })
    const registration = await core.domain.register(FOUNDATION_OWNER)
    assert.equal(
        await core.drive.enroll(facts()),
        false,
        "the foundation owner (disabled activation's registration) must not enroll or manage sessions",
    )
    await registration.dispose()
})

test("entry: a rejected RPC registration cannot fail inactive setup", async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "icm3-rpc-fail-"))
    mkdirSync(join(directory, ".opencode"))
    t.after(() => rmSync(directory, { recursive: true, force: true }))
    const errors: unknown[] = [],
        rejections: unknown[] = []
    const onRejection = (error: unknown) => {
        rejections.push(error)
    }
    process.on("unhandledRejection", onRejection)
    t.after(() => process.off("unhandledRejection", onRejection))
    t.mock.method(console, "error", (...args: unknown[]) => {
        errors.push(args)
    })
    const warning = t.mock.method(console, "warn", () => {})
    const cleanup = await plugin.setup({
        location: { directory },
        rpc: {
            register: async () => {
                throw new Error("rpc register rejected")
            },
        },
    } as any)
    if (typeof cleanup === "function") await cleanup()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(warning.mock.callCount(), 1)
    assert.equal(errors.length, 1)
    assert.deepEqual(rejections, [])
})

test("entry: a rejected deferred config toast leaves no unhandled rejection", async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "icm3-config-rpc-fail-"))
    mkdirSync(join(directory, ".opencode"))
    writeFileSync(
        join(directory, ".opencode", "icm.jsonc"),
        JSON.stringify({ contextAwareness: { mode: "invalid" } }),
    )
    t.after(() => rmSync(directory, { recursive: true, force: true }))
    const errors: unknown[] = [],
        rejections: unknown[] = []
    const onRejection = (error: unknown) => {
        rejections.push(error)
    }
    process.on("unhandledRejection", onRejection)
    t.after(() => process.off("unhandledRejection", onRejection))
    t.mock.method(console, "error", (...args: unknown[]) => {
        errors.push(args)
    })
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const core = createFake([], { sessionID: SESSION })
    let resources = 0, toasts = 0
    const handle = () => { resources++; return { dispose: async () => { resources-- } } }
    const bun = (globalThis as any).Bun
    ;(globalThis as any).Bun = { serve: () => {
        const owned = handle()
        return { port: 12345, unref() {}, stop: owned.dispose }
    } }
    t.after(() => { (globalThis as any).Bun = bun })
    const cleanup = await plugin.setup({
        location: { directory },
        context: core.domain,
        // The target host carries CP-ocp-094's seam, so this activation owes no absent-seam report.
        session: { get: async () => ({}), synthetic: async () => ({ id: "msg_notice" }), note: async () => ({ id: "msg_note" }),
            refreshInstructions: async () => ({ status: "unchanged" }),
            changes: createS14Fixture(() => core.drive.snapshot().rows), hook: async () => handle() },
        model: { transform: async () => handle() },
        tool: { transform: async (update: any) => { update({ add() {} }); return handle() }, hook: async () => handle() },
        command: { transform: async (update: any) => { update({ add() {} }); return handle() } },
        permission: { defaults: async () => handle(), assert: async () => {} },
        shell: { hook: async () => handle() },
        event: { subscribe: ({ signal }: { signal: AbortSignal }) => (async function* () {
            await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }))
        })() },
        rpc: {
            register: async () => ({ ...handle(), events: { emit: async (kind: string) => {
                assert.equal(kind, "toast")
                toasts++
                throw new Error("deferred toast delivery rejected")
            } } }),
        },
    } as any)
    try {
        assert.ok(resources > 0, "the native-shaped activation is operational before deferred delivery")
        assert.equal(toasts, 0)
        t.mock.timers.tick(7001)
        await new Promise((resolve) => setImmediate(resolve))
        assert.equal(toasts, 1, "failure is injected at the actual deferred RPC event, not registration")
    } finally {
        if (typeof cleanup === "function") await cleanup()
    }
    assert.equal(resources, 0, "all native-shaped registrations and IPC are disposed")
    assert.equal(await core.drive.enroll(facts()), false, "the Core owner registration is disposed too")
    assert.equal(errors.length, 1)
    assert.match(String(errors[0]), /deferred toast delivery rejected/)
    assert.deepEqual(rejections, [])
})

test("entry: unsupported host leaves no policy registrations, hooks, tools or IPC", async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "icm3-entry-"))
    // Stop project-config discovery inside this test's owned root, not DTD ancestry.
    mkdirSync(join(directory, ".opencode"))
    t.after(() => rmSync(directory, { recursive: true, force: true }))
    const events: unknown[] = []
    let active = 0
    const ctx: any = {
        location: { directory },
        rpc: {
            register: async () => {
                active++
                return {
                    events: {
                        emit: async (...args: unknown[]) => {
                            events.push(args)
                        },
                    },
                    dispose: async () => {
                        active--
                    },
                }
            },
        },
        tool: { transform: () => assert.fail("no tools"), hook: () => assert.fail("no tool hooks") },
        command: { transform: () => assert.fail("no commands") },
        session: { hook: () => assert.fail("no hooks") },
        shell: { hook: () => assert.fail("no shell environment") },
    }
    const cleanup = await plugin.setup(ctx)
    assert.equal(events.length, 1)
    assert.equal(active, 0)
    if (typeof cleanup === "function") await cleanup()
    assert.equal(active, 0)
})

test("K-8 round trip includes companion proof, control and epoch totals, with no transient state", () => {
    const state = createIcmV2State()
    Object.assign(state, {
        activated: true,
        checkpointEpoch: 4,
        managementCycleCount: 2,
        resetCount: 1,
        resetNoticeShown: true,
        capacityManagementOccurred: true,
        initManagementUsedThisEpoch: true,
        blockLabelHighWater: 9,
        accumulationAnchor: 1234.5,
        initControlRecord: {
            messageID: "msg_control",
            seq: 21,
            callID: "call",
            source: "tool",
            epoch: 4,
            used: false,
        },
        importProvenance: { icmVersion: "2.x", sidecarVersion: 7 },
        importedCompanions: Array.from({ length: 500 }, (_, index) => index * 2 + 1),
        stats: {
            manageTokenCounter: 30,
            totalManageTokens: 100,
            counterEpoch: "epoch",
            epochTotals: { previous: { manageTokenCounter: 10, totalManageTokens: 50 } },
        },
    })
    const encoded = encodeIcmV2State(state)
    const bytes = JSON.stringify(encoded)
    assert.ok(Buffer.byteLength(bytes) < 4096)
    assert.deepEqual(decodeIcmV2State(JSON.parse(bytes)), state)
    assert.equal(state.schema, ICM_STATE_SCHEMA)
    state.importedCompanions.push(2000)
    assert.equal(
        decodeIcmV2State(encoded).importedCompanions.length,
        500,
        "encode owns a detached value",
    )
    for (const blob of [
        { ...createIcmV2State(), phase: "management" },
        { ...createIcmV2State(), importedCompanions: [2, 2] },
        { ...createIcmV2State(), importedCompanions: [3, 2] },
        { ...createIcmV2State(), importedCompanions: [-1] },
        { ...createIcmV2State(), checkpointEpoch: 0.5 },
        { ...createIcmV2State(), accumulationAnchor: Infinity },
        { ...createIcmV2State(), accumulationAnchor: -1 },
        { ...createIcmV2State(), stats: { manageTokenCounter: Infinity, totalManageTokens: 0 } },
    ])
        assert.throws(() => decodeIcmV2State({ version: 1, blob }))
    assert.throws(() => decodeIcmV2State({ version: 2, blob: createIcmV2State() }))
    assert.throws(() => decodeIcmV2State(null))
    const sessionControl = createIcmV2State()
    sessionControl.initControlRecord = {
        messageID: "msg_shell",
        seq: 3,
        source: "session",
        epoch: 1,
        used: true,
    }
    assert.deepEqual(decodeIcmV2State(encodeIcmV2State(sessionControl)), sessionControl)
})

test("C-22 ConfigInput uses deferred v2 notifications and adds no configuration keys", async () => {
    const directory = mkdtempSync(join(tmpdir(), "icm3-config-"))
    const callbacks: (() => void)[] = [],
        toasts: any[] = []
    try {
        mkdirSync(join(directory, ".opencode"))
        writeFileSync(
            join(directory, ".opencode", "icm.jsonc"),
            JSON.stringify({
                tools: {
                    settings: {
                        protectedTools: [
                            "shell",
                            "bash",
                            "subagent",
                            "task",
                            "patch",
                            "apply_patch",
                        ],
                    },
                },
                contextAwareness: { mode: "not-a-mode" },
            }),
        )
        const input: ConfigInput = {
            directory,
            readHostPermissions: false,
            defer: (callback) => {
                callbacks.push(callback)
            },
            client: {
                notifications: {
                    toast: async (_session: string | null, body: unknown) => {
                        toasts.push(body)
                    },
                },
            },
        }
        const config = getConfig(input)
        assert.deepEqual(config.tools.settings.protectedTools, [
            "shell",
            "bash",
            "subagent",
            "task",
            "patch",
            "apply_patch",
        ])
        assert.equal(toasts.length, 0)
        assert.ok(callbacks.length > 0)
        for (const callback of callbacks) callback()
        await Promise.resolve()
        assert.ok(toasts.length > 0)
        assert.deepEqual(
            getInvalidConfigKeys({ tools: { settings: { protectedTools: ["shell", "task"] } } }),
            [],
        )
        assert.deepEqual(
            validateConfigTypes({ tools: { settings: { protectedTools: ["shell", "task"] } } }),
            [],
        )
        assert.ok(
            getInvalidConfigKeys({ readHostPermissions: false }).length > 0,
            "API option is not a config key",
        )
    } finally {
        rmSync(directory, { recursive: true, force: true })
    }
})

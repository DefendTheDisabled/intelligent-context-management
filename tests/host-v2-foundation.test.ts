import assert from "node:assert/strict"
import { test } from "node:test"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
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
} from "../.c0/packages/plugin/src/promise/acf-context"
import {
    activateFoundation,
    FOUNDATION_OWNER,
    ICM_CONTEXT_API_VERSION,
    INACTIVE_REPORT,
} from "../lib/host/v2/capability"
import {
    createIcmV2State,
    decodeIcmV2State,
    encodeIcmV2State,
    ICM_STATE_SCHEMA,
} from "../lib/host/v2/state"
import plugin from "../server"
import {
    getConfig,
    getInvalidConfigKeys,
    validateConfigTypes,
    type ConfigInput,
} from "../lib/config"

type IsAny<T> = 0 extends 1 & T ? true : false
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
void [noAny, anyControl, revisionControl, registrationTypecheck]

test("C0 smoke: construct exported fake, register trivial owner and read a view", async () => {
    assert.equal(ICM_CONTEXT_API_VERSION, CONTEXT_API_VERSION)
    const core = createFake(
        fixtureRows().filter((row) => row.seq <= 25),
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
    const result = await runContracts(fakeAdapter())
    assert.ok(result)
    assert.equal((await runControls()).length, 13)
})

test("C0 export manifest hashes exact LF bytes", () => {
    const root = fileURLToPath(new URL("../.c0/", import.meta.url))
    const manifest = JSON.parse(readFileSync(join(root, "SHA256.json"), "utf8"))
    assert.equal(manifest.pin, "01cf5b2129a4062d0febdc9e085c9d4eb8ed77d7")
    assert.equal(manifest.files.length, 15)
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

test("capability: missing subsystem and incompatible API report once, register no owner", async () => {
    for (const context of [
        undefined,
        {
            register: async () => {
                throw { _tag: "ContextApiIncompatible", core: 2, plugin: 1 }
            },
        },
    ]) {
        const reports: string[] = []
        assert.equal(
            await activateFoundation(context, async (message) => {
                reports.push(message)
            }),
            undefined,
        )
        assert.deepEqual(reports, [INACTIVE_REPORT])
    }
    const core = createFake([], { sessionID: SESSION })
    const registration = await activateFoundation(core.domain, async () => {
        assert.fail("compatible Core must not report inactive")
    })
    assert.ok(registration)
    assert.equal(
        await core.drive.enroll(facts()),
        false,
        "M1a stub must not enroll or manage sessions",
    )
    await registration.dispose()
})

test("entry: unsupported host leaves no policy registrations, hooks, tools or IPC", async () => {
    const events: unknown[] = []
    let active = 0
    const ctx: any = {
        location: { directory: process.cwd() },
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
        tool: { transform: () => assert.fail("no tools") },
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
        accumulationEpochStart: 15,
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

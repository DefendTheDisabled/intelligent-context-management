import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
    applyHostToolPermissions,
    deepCloneConfig,
    defaultConfig,
    getConfig,
    hostAgentPermissions,
    hostToolPermissions,
} from "../lib/config.js"
import type { Logger } from "../lib/logger.js"
import { createSessionState } from "../lib/state/state.js"
import { resolveManagementCapabilities } from "../lib/state/reset-eligibility.js"

const BUILT_INS = ["build", "plan", "general", "explore", "compaction", "title", "summary"]
const ALL_TOOLS = ["prune", "extract-distill", "compress", "execute-management"]
const WITHOUT_COMPRESS = ["prune", "extract-distill", "execute-management"]

function warningLogger() {
    const warnings: Array<{ message: string; data: unknown }> = []
    const logger = {
        warn(message: string, data: unknown) {
            warnings.push({ message, data })
        },
    } as unknown as Logger
    return { logger, warnings }
}

function agentView(permission: unknown) {
    return hostAgentPermissions({ agent: { a: { permission } } }).agentToolPermissions
}

describe("CP-ctx-078 configured per-agent tool rules", () => {
    it("T1 tool deny: records only the agent with a removing rule", () => {
        const view = hostAgentPermissions({
            agent: { a: { permission: { compress: "deny" } }, b: {} },
        }).agentToolPermissions
        assert.deepEqual([...view], [["a", { deny: ["compress"] }]])
        for (const name of [...BUILT_INS, "b"]) assert.equal(view.has(name), false)
    })

    it("T2 agent wildcard deny: an unrelated read allow leaves all ICM tools denied", () => {
        assert.deepEqual(agentView({ "*": "deny", read: "allow" }).get("a"), { deny: ALL_TOOLS })
    })

    it("T3 last match wins: the later compress allow overrides the wildcard deny", () => {
        assert.deepEqual(agentView({ "*": "deny", compress: "allow" }).get("a"), {
            deny: WITHOUT_COMPRESS,
        })
    })

    it("T4 pattern rules do not remove: includes the operator's nested task shape", () => {
        assert.equal(
            agentView({ compress: { x: "deny" }, task: { "*": "deny", y: "allow" } }).has("a"),
            false,
        )
    })

    it("T5 name wildcard parity: suffix and prefix wildcards match ICM tool names", () => {
        assert.deepEqual(agentView({ "*-management": "deny", "extract-*": "deny" }).get("a"), {
            deny: ["extract-distill", "execute-management"],
        })
    })

    it("T6 global layer: ICM's write precedes capture, and the agent deny follows it", () => {
        const config = deepCloneConfig(defaultConfig)
        config.tools.prune.permission = "allow"
        const host = {
            permission: { prune: "deny" },
            agent: { a: {}, b: { permission: { prune: "deny" } } },
        }
        applyHostToolPermissions(host, config, warningLogger().logger)
        assert.equal(host.permission.prune, "allow")
        assert.deepEqual(
            [...config.hostPermissions.agentToolPermissions],
            [["b", { deny: ["prune"] }]],
        )
    })

    it("T7 malformed input: evaluates the built-ins from global rules without throwing", () => {
        for (const agent of [undefined, "bad", null, [], new Date(0)]) {
            const view = hostAgentPermissions({ permission: { compress: "deny" }, agent })
            assert.deepEqual(
                [...view.agentToolPermissions],
                BUILT_INS.map((name) => [name, { deny: ["compress"] }]),
            )
        }
        const view = hostAgentPermissions({
            permission: { compress: "deny" },
            agent: {
                a: null,
                b: { permission: { prune: 3, compress: { x: 7 } } },
                c: { permission: 4 },
            },
        }).agentToolPermissions
        assert.deepEqual([...view.keys()], [...BUILT_INS, "a", "b", "c"])
        for (const rules of view.values()) assert.deepEqual(rules, { deny: ["compress"] })
        for (const malformed of [undefined, null, "bad", [], new Date(0)]) {
            assert.equal(hostAgentPermissions(malformed).agentToolPermissions.size, 0)
        }
    })

    it("T8 hook order and fail-safe: a failed refresh keeps the previous non-empty view", () => {
        const config = deepCloneConfig(defaultConfig)
        const { logger, warnings } = warningLogger()
        const host: any = { agent: { a: { permission: { compress: "deny" } } } }
        applyHostToolPermissions(host, config, logger)
        assert.deepEqual(host.permission, hostToolPermissions(config.tools))
        assert.deepEqual(
            [...config.hostPermissions.agentToolPermissions],
            [["a", { deny: ["compress"] }]],
        )
        const previous = config.hostPermissions
        const broken: any = {
            permission: { prune: "deny" },
            get agent() {
                throw new Error("agent getter failed")
            },
        }
        assert.doesNotThrow(() => applyHostToolPermissions(broken, config, logger))
        assert.deepEqual(broken.permission, hostToolPermissions(config.tools))
        assert.strictEqual(config.hostPermissions, previous)
        assert.deepEqual(warnings, [
            {
                message:
                    "Could not read per-agent tool rules from OpenCode's config; ICM keeps its previous view",
                data: { error: "agent getter failed" },
            },
        ])
    })

    it("T9 consumer link: compress is false while the other capabilities stay true", () => {
        const config = deepCloneConfig(defaultConfig)
        config.hostPermissions = hostAgentPermissions({
            agent: { a: { permission: { compress: "deny" } } },
        })
        const state = createSessionState()
        state.agentName = "a"
        assert.deepEqual(resolveManagementCapabilities(state, config), {
            compress: false,
            prune: true,
            distill: true,
            anyStageTool: true,
            execute: true,
            hasUsableManagementAndExecutePath: true,
        })
    })

    it("T10 old project shape is ignored by getConfig", () => {
        assert.equal(process.env.ICM_TEST_XDG_ISOLATED, "1", "requires the existing XDG preload")
        const root = mkdtempSync(join(tmpdir(), "cp078-"))
        const previousConfigDir = process.env.OPENCODE_CONFIG_DIR
        try {
            process.env.OPENCODE_CONFIG_DIR = join(root, "config")
            mkdirSync(process.env.OPENCODE_CONFIG_DIR)
            writeFileSync(
                join(root, "opencode.json"),
                JSON.stringify({ agents: { a: { tools: { deny: ["compress"] } } } }),
            )
            const config = getConfig({
                directory: root,
                client: { tui: { showToast: async () => ({}) } },
            } as any)
            assert.equal(config.hostPermissions.agentToolPermissions.size, 0)
        } finally {
            if (previousConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
            else process.env.OPENCODE_CONFIG_DIR = previousConfigDir
            rmSync(root, { recursive: true, force: true })
        }
    })

    it("T11 global order and built-ins: replacing a key does not move it past a later wildcard", () => {
        for (const [permission, expected] of [
            [{ compress: "allow", "*": "deny" }, ["compress"]],
            [{ "*": "deny", compress: "allow" }, []],
        ] as const) {
            const config = deepCloneConfig(defaultConfig)
            const host = { permission: { ...permission }, agent: {} }
            applyHostToolPermissions(host, config, warningLogger().logger)
            assert.deepEqual(
                [...config.hostPermissions.agentToolPermissions],
                expected.length > 0 ? BUILT_INS.map((name) => [name, { deny: expected }]) : [],
            )
        }
    })

    it("T12 a later pattern rule supersedes a whole-tool deny for removal only", () => {
        assert.deepEqual(agentView({ "*": "deny", compress: { x: "allow" } }).get("a"), {
            deny: WITHOUT_COMPRESS,
        })
        assert.deepEqual(agentView({ compress: { x: "allow" }, "*": "deny" }).get("a"), {
            deny: ALL_TOOLS,
        })
    })

    it("T13 matcher details: question mark, optional trailing arguments, platform case and ask", () => {
        for (const permission of [{ "compres?": "deny" }, { "compress *": "deny" }]) {
            assert.deepEqual(agentView(permission).get("a"), { deny: ["compress"] })
        }
        assert.deepEqual(
            agentView({ COMPRESS: "deny" }).get("a"),
            process.platform === "win32" ? { deny: ["compress"] } : undefined,
        )
        assert.equal(agentView({ compress: "ask" }).has("a"), false)
    })

    it("T14 no removing rules: the default consumer capabilities are unchanged", () => {
        const config = deepCloneConfig(defaultConfig)
        applyHostToolPermissions({ agent: { a: {} } }, config, warningLogger().logger)
        const state = createSessionState()
        state.agentName = "a"
        assert.equal(config.hostPermissions.agentToolPermissions.size, 0)
        assert.deepEqual(resolveManagementCapabilities(state, config), {
            compress: true,
            prune: true,
            distill: true,
            anyStageTool: true,
            execute: true,
            hasUsableManagementAndExecutePath: true,
        })
    })
})

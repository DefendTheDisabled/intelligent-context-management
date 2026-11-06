import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { getConfig, hostAgentPermissions } from "../lib/config.js"

const BUILT_INS = ["build", "plan", "general", "explore", "compaction", "title", "summary"]
const ALL_TOOLS = ["prune", "extract-distill", "compress", "execute-management"]
const WITHOUT_COMPRESS = ["prune", "extract-distill", "execute-management"]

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

    // RETIRED (v1-only), 8 cases: T6 global layer, T8 hook order and fail-safe, T9 consumer link,
    // T11 global order and built-ins, T14 no removing rules, T16 deny direction, T16 re-allow
    // direction, T17 deferred evaluation. Each armed v1's config hook (`applyHostToolPermissions`),
    // which left the 3.x line with the other v1-host orphans (necessity recheck N4); canonical v1
    // keeps them. 3.x installs permission defaults in `host/v2/activation-services.ts`, covered by
    // host-v2-tool-permission. The pure evaluator `hostAgentPermissions` cases (T1-T5, T7, T10,
    // T12, T13, T15) stay; on 3.x nothing arms it (see `lib/config.ts`, pendingHostPermissions).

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

    it("T15(a) object-form whole-tool rule: a last star deny removes compress", () => {
        assert.deepEqual(agentView({ compress: { x: "allow", "*": "deny" } }).get("a"), {
            deny: ["compress"],
        })
    })

    it("T15(b) object-form whole-tool rule: a later pattern allow wins", () => {
        assert.equal(agentView({ compress: { "*": "deny", x: "allow" } }).has("a"), false)
    })

    it("T15(c) a pattern deny supersedes a whole-tool deny without removing compress", () => {
        assert.deepEqual(agentView({ "*": "deny", compress: { x: "deny" } }).get("a"), {
            deny: WITHOUT_COMPRESS,
        })
    })

})

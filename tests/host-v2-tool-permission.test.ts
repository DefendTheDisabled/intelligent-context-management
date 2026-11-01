import assert from "node:assert/strict"
import { test } from "node:test"
import { registerManagementTools, type ToolEffect } from "../lib/host/v2/tools"

// Specification fake, not real-Core acceptance. Q-Z1 (ISC13922): built-in rules,
// globals, defaults absent for named globals, configured per-agent rules, session.
// ICM neither sorts nor evaluates these in production; Core's S12 owns that matrix.
const names = ["prune", "extract-distill", "compress", "execute-management"] as const
type Effect = "allow" | "ask" | "deny"
type Rule = { action: string; effect: Effect; resource?: string }
type Layers = { builtin?: Rule[]; global?: Rule[]; own?: Rule[]; session?: Rule[] }
const r = (action: string, effect: Effect, resource = "*"): Rule => ({ action, effect, resource })
function effect(layers: Layers, name: string): Effect {
    const global = layers.global ?? []
    const rules = [
        ...(layers.builtin ?? [r("*", "allow")]),
        ...global,
        ...names
            .filter((name) => !global.some((rule) => rule.action === name))
            .map((name) => r(name, "allow")),
        ...(layers.own ?? []),
        ...(layers.session ?? []),
    ]
    return (
        rules.findLast(
            (rule) =>
                (rule.action === "*" || rule.action === name) &&
                (rule.resource === "*" || rule.resource === undefined),
        )?.effect ?? "ask"
    )
}
const native = (name: string, agent = "build") => ({
    sessionID: "ses_" + name,
    agent,
    messageID: "msg_" + name,
    id: "call_" + name,
    signal: new AbortController().signal,
    progress: async () => {},
})
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
async function world(
    layers: Layers = {},
    setting: ToolEffect = "allow",
    options: {
        active?: () => boolean
        body?: (ctx: any) => Promise<void>
        lock?: () => void
    } = {},
) {
    const tools = new Map<string, any>(),
        calls: any[] = [],
        events: string[] = []
    const denied = new Error("host deny"),
        declined = new Error("host declined ask")
    let reply: ((yes: boolean) => void) | undefined
    await registerManagementTools(
        {
            location: { directory: "work" },
            permission: {
                assert: async (input: any) => {
                    calls.push(input)
                    events.push("assert:" + input.action)
                    const answer = effect(layers, input.action)
                    if (answer === "deny") throw denied
                    if (answer === "ask")
                        await new Promise<void>((resolve, reject) => {
                            reply = (yes) => {
                                reply = undefined
                                yes ? resolve() : reject(declined)
                            }
                        })
                },
            },
            tool: {
                transform: async (fn: any) => {
                    fn({ add: (tool: any) => tools.set(tool.name, tool) })
                    return { dispose: async () => {} }
                },
            },
        } as any,
        Object.fromEntries(
            names.map((name) => [
                name,
                {
                    effect: setting,
                    tool: {
                        description: name,
                        args: {},
                        execute: async (_: unknown, ctx: any) => {
                            events.push("body:" + name)
                            await options.body?.(ctx)
                            return name
                        },
                    },
                },
            ]),
        ) as any,
        options.active,
        async (_id, run) => {
            options.lock?.()
            return run()
        },
    )
    return {
        tools,
        calls,
        events,
        denied,
        declined,
        asking: () => !!reply,
        reply: (yes: boolean) => {
            assert.ok(reply, "a host ask is pending")
            reply(yes)
        },
    }
}

test("C-29 every invocation asserts once, with native identity, before its body", async () => {
    const w = await world({}, "ask", {
        body: async (ctx) => {
            await ctx.ask({ permission: "compress", patterns: ["*"], always: ["*"], metadata: {} })
        },
    })
    for (const name of names) {
        const ctx = native(name, "agent_" + name)
        assert.deepEqual(await w.tools.get(name).execute({}, ctx), { content: name })
        assert.deepEqual(w.calls.at(-1), {
            sessionID: ctx.sessionID,
            agent: ctx.agent,
            action: name,
            resources: ["*"],
            save: ["*"],
            source: { type: "tool", messageID: ctx.messageID, id: ctx.id },
        })
        assert.equal(
            w.asking(),
            false,
            "legacy ask registration and a core petition add no question",
        )
    }
    assert.equal(w.calls.length, 4)
    assert.deepEqual(
        w.events,
        names.flatMap((name) => ["assert:" + name, "body:" + name]),
    )
    await w.tools.get("compress").execute({}, native("compress"))
    assert.equal(w.calls.length, 5, "not once at registration, nor once per session")
    const disabled = await world({}, "deny")
    assert.equal(disabled.tools.size, 0)
    assert.equal(disabled.calls.length, 0)
})

const cases: { name: string; layers: Layers; outcome: Effect | ((name: string) => Effect) }[] = [
    { name: "global wildcard deny", layers: { global: [r("*", "deny")] }, outcome: "allow" },
    { name: "global wildcard ask", layers: { global: [r("*", "ask")] }, outcome: "allow" },
    {
        name: "configured agent wildcard deny governs",
        layers: { own: [r("*", "deny")] },
        outcome: "deny",
    },
    {
        name: "configured agent wildcard ask governs",
        layers: { own: [r("*", "ask")] },
        outcome: "ask",
    },
    {
        name: "explore built-in wildcard precedes defaults",
        layers: { builtin: [r("*", "deny")] },
        outcome: "allow",
    },
    {
        name: "global named ask drops its default",
        layers: { global: [r("compress", "ask")] },
        outcome: (name) => (name === "compress" ? "ask" : "allow"),
    },
    {
        name: "global named deny drops its default",
        layers: { global: [r("compress", "deny")] },
        outcome: (name) => (name === "compress" ? "deny" : "allow"),
    },
    {
        name: "agent named ask after global deny",
        layers: { global: [r("*", "deny")], own: [r("extract-distill", "ask")] },
        outcome: (name) => (name === "extract-distill" ? "ask" : "allow"),
    },
    {
        name: "agent named deny after global named allow",
        layers: { global: [r("prune", "allow")], own: [r("prune", "deny")] },
        outcome: (name) => (name === "prune" ? "deny" : "allow"),
    },
    {
        name: "agent wildcard ask after global named allow",
        layers: { global: [r("compress", "allow")], own: [r("*", "ask")] },
        outcome: "ask",
    },
    {
        name: "session named ask narrows last",
        layers: { session: [r("execute-management", "ask")] },
        outcome: (name) => (name === "execute-management" ? "ask" : "allow"),
    },
    {
        name: "session wildcard deny narrows last",
        layers: { session: [r("*", "deny")] },
        outcome: "deny",
    },
    {
        name: "resource-scoped named global drops default for every resource",
        layers: { global: [r("*", "ask"), r("compress", "deny", "src/*")] },
        outcome: (name) => (name === "compress" ? "ask" : "allow"),
    },
]
for (const scenario of cases)
    test("C-29 Q-Z1 simulated K-13: " + scenario.name, async () => {
        for (const name of names) {
            const expected =
                typeof scenario.outcome === "function" ? scenario.outcome(name) : scenario.outcome
            const w = await world(scenario.layers)
            const call = w.tools.get(name).execute({}, native(name))
            if (expected === "allow") {
                await call
                assert.deepEqual(w.events, ["assert:" + name, "body:" + name])
                continue
            }
            if (expected === "deny") {
                await assert.rejects(call, (error) => error === w.denied)
                assert.deepEqual(w.events, ["assert:" + name])
                continue
            }
            await tick()
            assert.equal(w.asking(), true)
            assert.deepEqual(w.events, ["assert:" + name])
            const refusal = assert.rejects(call, (error) => error === w.declined)
            w.reply(false)
            await refusal
            assert.deepEqual(w.events, ["assert:" + name])
            const again = w.tools.get(name).execute({}, native(name))
            await tick()
            w.reply(true)
            await again
            assert.deepEqual(w.events, ["assert:" + name, "assert:" + name, "body:" + name])
        }
    })

test("C-29 a pending host ask holds no session lock; closing activation before its answer runs nothing", async () => {
    let open = true,
        locks = 0
    const w = await world({ own: [r("*", "ask")] }, "allow", {
        active: () => open,
        lock: () => {
            locks++
        },
    })
    const call = w.tools.get("compress").execute({}, native("compress"))
    await tick()
    assert.equal(w.asking(), true)
    assert.equal(locks, 0)
    open = false
    const refusal = assert.rejects(call, /activation is closed/)
    w.reply(true)
    await refusal
    assert.equal(locks, 0)
    assert.deepEqual(w.events, ["assert:compress"])
    await assert.rejects(
        w.tools.get("compress").execute({}, native("compress")),
        /activation is closed/,
    )
    assert.equal(w.calls.length, 1)
})

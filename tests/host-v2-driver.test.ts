import assert from "node:assert/strict"
import { test } from "node:test"
import type { OwnerHooks, ContextDomain, PreRenderFacts } from "../lib/host/v2/owner-contract"
import { ICM_HOOK_BUDGETS } from "../lib/host/v2/owner-contract"
import { createIcmV2Owner, type IcmV2OwnerSession } from "../lib/host/v2/owner"
import {
    recommendCompactModelDelivery,
    registerCompactDeliveryDefault,
} from "../lib/host/v2/model-defaults"
import { pathToFileURL } from "node:url"
import { resolve } from "node:path"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { loadA3V1 } from "./host-v2-a3-v1"
import { loadContextRuntime } from "../lib/host/v2/capability"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { facts, fixtureRows, SESSION } from "../.c0/packages/core/test/acf/context/suite"

function deferred() {
    let resolve!: () => void
    const promise = new Promise<void>((done) => {
        resolve = done
    })
    return { promise, resolve }
}
function ownerHarness(
    overrides: {
        core?: ReturnType<typeof createFake>
        context?: ContextDomain
        restore?: (entry: IcmV2OwnerSession) => Promise<void>
        hooks?: Partial<OwnerHooks>
        loadRuntime?: typeof loadContextRuntime
        now?: () => number
        observeFacts?: (facts: PreRenderFacts) => void
    } = {},
) {
    const core =
        overrides.core ??
        createFake(
            fixtureRows().filter((row) => row.seq <= 7),
            { sessionID: SESSION },
        )
    const logs: Array<[string, unknown]> = [],
        warnings: Array<[string, unknown]> = []
    let restores = 0
    const owner = createIcmV2Owner(
        { context: overrides.context ?? core.domain },
        {
            config: deepCloneConfig(defaultConfig),
            enrollmentReady: () => true,
            isSubagent: async () => false,
            reader: {
                restore: async (_session, entry) => {
                    restores++
                    await overrides.restore?.(entry)
                },
                operationSurvives: async () => true,
            },
            hooks: {
                preRender: async () => {},
                project: async () => ({ figure: 37, overTrigger: false }),
                floor: async () => ({}),
                prepared: async () => {},
                ...overrides.hooks,
            },
            observeFacts: overrides.observeFacts,
            invalidatePlaceholders: () => {},
            queueDropped: () => {},
            log: (message, detail) => logs.push([message, detail]),
            warn: (message, detail) => warnings.push([message, detail]),
            loadRuntime: overrides.loadRuntime,
            now: overrides.now,
        },
    )
    return { owner, core, logs, warnings, restores: () => restores }
}

test("M2b early facts: cold waits publish current facts first and an old callback cannot delegate late", async () => {
    const reached = deferred(),
        release = deferred()
    const observations: PreRenderFacts[] = [],
        delegates: PreRenderFacts[] = []
    const h = ownerHarness({
        restore: async () => {
            reached.resolve()
            await release.promise
        },
        observeFacts: (facts) => observations.push(facts),
        hooks: {
            preRender: async (facts) => {
                delegates.push(facts)
            },
        },
    })
    await h.owner.register()
    await h.core.drive.enroll(facts())
    const first = facts(),
        second = { ...facts(), apiModelID: "new-serving-model" }
    const old = h.owner.registration.hooks.preRender(first)
    await reached.promise
    assert.deepEqual(observations, [first])
    const current = h.owner.registration.hooks.preRender(second)
    assert.deepEqual(observations, [first, second], "facts precede the first cold await")
    release.resolve()
    await Promise.all([old, current])
    assert.deepEqual(delegates, [second])
})

test("M2b cold completion: a context waiter includes initialization and the cold delegate, not warm work", async () => {
    const reached = deferred(), release = deferred()
    const warmReached = deferred(), warmRelease = deferred()
    let block = true
    const h = ownerHarness({ hooks: { preRender: async () => {
        if (block) { reached.resolve(); await release.promise }
        else { warmReached.resolve(); await warmRelease.promise }
    } } })
    const registration = await h.owner.register()
    await h.core.drive.enroll(facts())
    const first = h.owner.registration.hooks.preRender(facts())
    await reached.promise
    let done = false
    const context = h.owner.waitForCold(SESSION).then(() => { done = true })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(done, false, "cold policy exists, but its delegate is not finished")
    release.resolve()
    await Promise.all([first, context])
    assert.equal(done, true)
    assert.equal(h.owner.sessions.get(SESSION)!.policy!.agentName, facts().agent)
    block = false
    const warm = h.owner.registration.hooks.preRender(facts())
    await warmReached.promise
    let warmWaited = false
    const notJoined = h.owner.waitForCold(SESSION).then(() => { warmWaited = true })
    try {
        await new Promise((resolve) => setImmediate(resolve))
        assert.equal(warmWaited, true, "ordinary warm work is not cold initialization")
    } finally {
        warmRelease.resolve()
        await Promise.all([warm, notJoined])
    }
    await registration.dispose()
})

test("M2b cold completion: an older completion cannot release a newer cold wait", async () => {
    const enteredA = deferred(), enteredB = deferred(), releaseA = deferred(), releaseB = deferred()
    let calls = 0
    const h = ownerHarness({ hooks: { preRender: async () => {
        if (++calls === 1) { enteredA.resolve(); await releaseA.promise }
        else { enteredB.resolve(); await releaseB.promise }
    } } })
    const registration = await h.owner.register()
    await h.core.drive.enroll(facts())
    const a = h.owner.registration.hooks.preRender(facts())
    await enteredA.promise
    let done = false
    const context = h.owner.waitForCold(SESSION).then(() => { done = true })
    const b = h.owner.registration.hooks.preRender(facts())
    await enteredB.promise
    releaseA.resolve()
    await a
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(done, false)
    releaseB.resolve()
    await Promise.all([b, context])
    assert.equal(done, true)
    await registration.dispose()
})

test("M2b cold lane: a late cold lifecycle cannot overwrite preRender's published entry", async () => {
    const reached = deferred(),
        release = deferred()
    let first = true
    const h = ownerHarness({
        restore: async () => {
            if (first) {
                first = false
                reached.resolve()
                await release.promise
            }
        },
    })
    await h.owner.register()
    await h.core.drive.enroll(facts())
    const render = h.owner.registration.hooks.preRender(facts())
    await reached.promise
    const reaction = h.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: SESSION })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(h.restores(), 1)
    release.resolve()
    await assert.doesNotReject(render)
    const published = h.owner.sessions.get(SESSION)!
    published.policy!.promotedCallIds.add("preserved-grant")
    published.policy!.contextAwareness.managementPhaseActive = true
    await reaction
    assert.equal(h.owner.sessions.get(SESSION), published)
    assert.equal(h.restores(), 1, "warm reconcile must not create another policy")
    assert.equal(published.policy!.promotedCallIds.has("preserved-grant"), true)
    assert.equal(published.policy!.contextAwareness.managementPhaseActive, true)
})

test("M2b cold lane: preRender adopts a cold lifecycle's entry and initializes it once", async () => {
    const reached = deferred(),
        release = deferred()
    const h = ownerHarness({
        restore: async () => {
            reached.resolve()
            await release.promise
        },
    })
    await h.owner.register()
    await h.core.drive.enroll(facts())
    const reaction = h.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: SESSION })
    await reached.promise
    const render = h.owner.registration.hooks.preRender(facts())
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(h.restores(), 1)
    release.resolve()
    await reaction
    const published = h.owner.sessions.get(SESSION)!
    published.policy!.promotedCallIds.add("lifecycle-grant")
    await assert.doesNotReject(render)
    assert.equal(h.owner.sessions.get(SESSION), published)
    assert.equal(h.restores(), 1)
    assert.equal(published.policy!.promotedCallIds.has("lifecycle-grant"), true)
    assert.equal(published.policy!.agentName, facts().agent)
})

test("M2b cold lane: two cold preparations share one entry; a rejected initializer can retry", async () => {
    let reads = 0
    const h = ownerHarness({
        restore: async () => {
            if (++reads === 1) throw new Error("reader failed")
        },
    })
    await h.owner.register()
    await h.core.drive.enroll(facts())
    await assert.rejects(h.owner.registration.hooks.preRender(facts()), /reader failed/)
    assert.equal(h.owner.sessions.size, 0)
    await Promise.all([
        h.owner.registration.hooks.preRender(facts()),
        h.owner.registration.hooks.preRender(facts()),
    ])
    assert.equal(h.owner.sessions.size, 1)
    assert.equal(reads, 2)
})

test("M2b runtime: handshake precedes load, every hook is gated during it, failure disposes and preserves cause", async () => {
    const pause = deferred(),
        reached = deferred()
    const order: string[] = []
    const cause = new Error("runtime missing")
    const core = createFake(
        fixtureRows().filter((row) => row.seq <= 7),
        { sessionID: SESSION },
    )
    const h = ownerHarness({
        core,
        context: {
            ...core.domain,
            register: async (input) => {
                order.push("register")
                const handle = await core.domain.register(input)
                return {
                    dispose: async () => {
                        order.push("dispose")
                        await handle.dispose()
                        throw new Error("dispose failed")
                    },
                }
            },
        },
        loadRuntime: async () => {
            order.push("load")
            reached.resolve()
            await pause.promise
            throw cause
        },
    })
    const registering = h.owner.register()
    // Attach rejection before releasing the loader, avoiding an unhandled rejection.
    const rejected = assert.rejects(registering, (error) => error === cause)
    await reached.promise
    const hooks = h.owner.registration.hooks
    const candidates = [
        () => hooks.preRender(facts()),
        () =>
            hooks.project({
                ...facts(),
                assistantMessageID: "msg_attempt" as any,
                attempt: 0,
                request: {} as any,
                sources: new Map(),
            }),
        () =>
            hooks.floor({
                sessionID: SESSION,
                revision: 0,
                mode: "prepare",
                projected: 100,
                tailSeq: 7,
            }),
        () =>
            hooks.prepared({
                sessionID: SESSION,
                assistantMessageID: "msg_attempt" as any,
                attempt: 0,
                revision: 0,
                boundary: "latest",
                population: { boundary: 0, skipped: [] },
                intervals: [],
                request: {} as any,
            }),
        () => hooks.lifecycle({ type: "reconcile", sessionID: SESSION }),
    ]
    for (const call of candidates) await assert.rejects(call(), /hooks unavailable/)
    assert.equal(h.owner.sessions.size, 0)
    assert.equal(h.restores(), 0)
    pause.resolve()
    await rejected
    assert.deepEqual(order, ["register", "load", "dispose"])
    assert.equal(h.owner.sessions.size, 0)
})

test("M2b runtime: rejected API handshake never loads the shared runtime", async () => {
    let loaded = 0
    const cause = Object.assign(new Error("incompatible"), { _tag: "ContextApiIncompatible" })
    const h = ownerHarness({
        context: {
            ...createFake([], { sessionID: SESSION }).domain,
            register: async () => {
                throw cause
            },
        },
        loadRuntime: async () => {
            loaded++
            return loadContextRuntime()
        },
    })
    await assert.rejects(h.owner.register(), (error) => error === cause)
    assert.equal(loaded, 0)
})

test("M2b disposal: drains a cold publisher and clears even when registration disposal rejects", async () => {
    const reached = deferred(),
        release = deferred()
    const core = createFake(
        fixtureRows().filter((row) => row.seq <= 7),
        { sessionID: SESSION },
    )
    const delegated: string[] = []
    const h = ownerHarness({
        core,
        hooks: {
            project: async () => { delegated.push("project"); return { figure: 37, overTrigger: false } },
            floor: async () => { delegated.push("floor"); return {} },
            prepared: async () => { delegated.push("prepared") },
        },
        context: {
            ...core.domain,
            register: async (input) => {
                const handle = await core.domain.register(input)
                return {
                    dispose: async () => {
                        await handle.dispose()
                        throw new Error("handle cleanup failed")
                    },
                }
            },
        },
        restore: async () => {
            reached.resolve()
            await release.promise
        },
    })
    const handle = await h.owner.register()
    await h.core.drive.enroll(facts())
    const render = h.owner.registration.hooks.preRender(facts())
    const renderRejected = assert.rejects(render, /hooks unavailable|lost authority before publication/)
    await reached.promise
    const hooks = h.owner.registration.hooks
    const view = await core.domain.view(SESSION, { presented: false, boundary: "latest" })
    const request: any = { system: [], messages: [], tools: [] }
    const calls = [
        () => hooks.project({ ...facts(), revision: view.revision, assistantMessageID: "msg_attempt" as any,
            attempt: 0, request, sources: new Map() }),
        () => hooks.floor({ sessionID: SESSION, revision: view.revision, mode: "prepare", projected: 100,
            tailSeq: view.rows.at(-1)!.seq }),
        () => hooks.prepared({ sessionID: SESSION, assistantMessageID: "msg_attempt" as any, attempt: 0,
            revision: view.revision, boundary: facts().model, population: view.population!, intervals: [], request }),
    ]
    for (const call of calls) await assert.doesNotReject(call())
    assert.deepEqual(delegated, ["project", "floor", "prepared"], "valid captured delegates are live before closing")
    const disposing = handle.dispose()
    const disposalRejected = assert.rejects(disposing, /handle cleanup failed/)
    try {
        await new Promise((resolve) => setImmediate(resolve))
        // The real cold publisher still blocks disposal's drain. runtimeReady has
        // not yet been cleared, so it cannot independently mask the closing gate.
        for (const call of calls) await assert.rejects(call(), /hooks unavailable/)
        assert.deepEqual(delegated, ["project", "floor", "prepared"], "no request delegates run during closing")
    } finally {
        release.resolve()
        await Promise.all([renderRejected, disposalRejected])
    }
    assert.equal(h.owner.sessions.size, 0)
    await assert.rejects(h.owner.registration.hooks.preRender(facts()), /hooks unavailable/)
})

test("M2b budgets: each dispatch warns only above its own budget, including a failed hook", async () => {
    let clock = 0,
        duration = 0
    const h = ownerHarness({
        now: () => clock,
        hooks: {
            preRender: async () => {
                clock += duration
            },
            project: async () => {
                clock += duration
                return { figure: 37, overTrigger: false }
            },
            floor: async () => {
                clock += duration
                return {}
            },
            prepared: async () => {
                clock += duration
            },
        },
    })
    await h.owner.register()
    await h.core.drive.enroll(facts())
    await h.owner.registration.hooks.preRender(facts())
    const hooks = h.owner.registration.hooks
    const calls = {
        preRender: () => hooks.preRender(facts()),
        project: () =>
            hooks.project({
                ...facts(),
                assistantMessageID: "msg_attempt" as any,
                attempt: 0,
                request: {} as any,
                sources: new Map(),
            }),
        floor: () =>
            hooks.floor({
                sessionID: SESSION,
                revision: 0,
                mode: "prepare",
                projected: 100,
                tailSeq: 7,
            }),
        prepared: () =>
            hooks.prepared({
                sessionID: SESSION,
                assistantMessageID: "msg_attempt" as any,
                attempt: 0,
                revision: 0,
                boundary: "latest",
                population: { boundary: 0, skipped: [] },
                intervals: [],
                request: {} as any,
            }),
    }
    for (const [name, call] of Object.entries(calls)) {
        duration = ICM_HOOK_BUDGETS[name as keyof typeof calls]
        const before = h.warnings.length
        await call()
        assert.equal(h.warnings.length, before, `exactly ${name}'s budget is not overrun`)
        duration++
        await call()
        assert.equal(h.warnings.length, before + 1)
        assert.deepEqual(h.warnings.at(-1), [
            "ICM hook budget exceeded",
            { hook: name, milliseconds: duration, budget: duration - 1 },
        ])
    }
    assert.equal(
        (await calls.project()).figure,
        37,
        "dispatch returns the accounting handler's value",
    )
    const failing = ownerHarness({
        now: () => clock,
        hooks: {
            prepared: async () => {
                clock += 26
                throw new Error("hook failed")
            },
        },
    })
    await failing.owner.register()
    await assert.rejects(
        failing.owner.registration.hooks.prepared({
            sessionID: SESSION,
            assistantMessageID: "msg_attempt" as any,
            attempt: 0,
            revision: 0,
            boundary: "latest",
            population: { boundary: 0, skipped: [] },
            intervals: [],
            request: {} as any,
        }),
        /hook failed/,
    )
    assert.equal(failing.warnings.length, 1)
})

function modelEditor(models: Array<any>) {
    const updates: string[] = []
    return {
        models,
        updates,
        list: () => models,
        update: (providerID: string, modelID: string, update: (model: any) => void) => {
            updates.push(`${providerID}/${modelID}`)
            update(models.find((model) => model.providerID === providerID && model.id === modelID))
        },
    }
}
test("M2b defaults: exact provider/model precedence matches v1; explicit policy and existing default are untouched", async () => {
    const config = deepCloneConfig(defaultConfig)
    config.contextAwareness.modelModes = {
        claude: "compact",
        "p/claude": "optimize",
        "p/full": "compact",
        "p/unavailable": "compact",
        explicit: "compact",
        refusing: "compact",
        existing: "compact",
    }
    const editor = modelEditor([
        { providerID: "p", id: "claude" },
        { providerID: "q", id: "claude" },
        { providerID: "p", id: "full" },
        { providerID: "p", id: "full-suffix" },
        { providerID: "p", id: "explicit", settings: { notices: { requestOnly: "allow" } } },
        { providerID: "p", id: "refusing", settings: { notices: { requestOnly: "refuse" } } },
        { providerID: "p", id: "existing", notices: { default: "allow" } },
    ])
    recommendCompactModelDelivery(editor, config)
    assert.deepEqual(editor.updates, ["q/claude", "p/full"])
    assert.deepEqual(editor.models[0], { providerID: "p", id: "claude" })
    assert.equal(editor.models[1].notices.default, "refuse")
    assert.equal(editor.models[2].notices.default, "refuse")
    assert.equal(editor.models[3].notices, undefined)
    assert.deepEqual(editor.models[4], {
        providerID: "p",
        id: "explicit",
        settings: { notices: { requestOnly: "allow" } },
    })
    assert.deepEqual(editor.models[5], {
        providerID: "p",
        id: "refusing",
        settings: { notices: { requestOnly: "refuse" } },
    })
    assert.deepEqual(editor.models[6].notices, { default: "allow" })
    recommendCompactModelDelivery(editor, config)
    assert.equal(editor.updates.length, 2, "a replayed transform makes no extra update")
    // The v1 comparison runs PINNED v1's config-hook default (the 3.x line no longer carries
    // it): qualified by loadA3V1 before its module is imported, as host-v2-cold-legacy-domain does.
    const approved = "C:/ai-work/DTD/context-management/intelligent-context-management"
    const root = process.env.ICM_V1_PHASE_ORACLE ?? approved
    assert.equal(resolve(root).toLowerCase(), resolve(approved).toLowerCase(), "only the approved external v1 oracle")
    await loadA3V1(root)
    const { recommendCompactDelivery } = await import(pathToFileURL(`${root}/lib/request-mode.ts`).href)
    const legacy: any = {
        provider: {
            p: {
                models: { claude: {}, full: {}, explicit: { notices: { requestOnly: "allow" } } },
            },
            q: { models: { claude: {} } },
        },
    }
    recommendCompactDelivery(legacy, config)
    assert.equal(
        legacy.provider.q.models.claude.notices.requestOnly,
        editor.models[1].notices.default,
    )
    assert.equal(
        legacy.provider.p.models.full.notices.requestOnly,
        editor.models[2].notices.default,
    )
    assert.equal(
        legacy.provider.p.models.explicit.notices.requestOnly,
        editor.models[4].settings.notices.requestOnly,
    )
    let disposed = false
    const handle = await registerCompactDeliveryDefault(
        {
            transform: async (transform: any) => {
                transform(editor)
                return {
                    dispose: async () => {
                        disposed = true
                    },
                }
            },
        } as any,
        config,
    )
    await handle.dispose()
    assert.equal(disposed, true)
})

test("M2b defaults: update-time explicit values survive a stale list snapshot", () => {
    const config = deepCloneConfig(defaultConfig)
    config.contextAwareness.modelModes = { compact: "compact" }
    for (const overrides of [
        { settings: { notices: { requestOnly: "allow" } } },
        { notices: { default: "allow" } },
    ]) {
        const current: any = { providerID: "p", id: "compact", ...structuredClone(overrides) }
        recommendCompactModelDelivery(
            {
                list: () => [{ providerID: "p", id: "compact" }] as any,
                update: (_provider, _model, change) => change(current),
            },
            config,
        )
        assert.deepEqual(current, { providerID: "p", id: "compact", ...overrides })
    }
})

test("M2b lifecycle budget: cold lifecycle overrun warns; exact budget does not", async () => {
    for (const duration of [1000, 1001]) {
        let clock = 0
        let reads = 0
        const core = createFake(
            fixtureRows().filter((row) => row.seq <= 7),
            { sessionID: SESSION },
        )
        const h = ownerHarness({
            core,
            now: () => clock,
            context: {
                ...core.domain,
                view: async (...args) => {
                    if (reads++ === 0) clock += duration
                    return core.domain.view(...args)
                },
            },
        })
        await h.owner.register()
        await h.core.drive.enroll(facts())
        await h.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: SESSION })
        assert.equal(reads, 2, "cold lifecycle includes its final metadata HEAD check; duration prices the whole hook")
        assert.equal(h.warnings.length, duration === 1000 ? 0 : 1)
        if (duration > 1000)
            assert.deepEqual(h.warnings[0], [
                "ICM hook budget exceeded",
                { hook: "lifecycle", milliseconds: 1001, budget: 1000 },
            ])
    }
})

test("M2b disposal lane: an earlier settled callback cannot erase a newer pending reaction", async () => {
    const reached = [deferred(), deferred()]
    const release = [deferred(), deferred()]
    let blocking = false,
        calls = 0
    const core = createFake(
        fixtureRows().filter((row) => row.seq <= 7),
        { sessionID: SESSION },
    )
    const h = ownerHarness({
        core,
        context: {
            ...core.domain,
            view: async (...args) => {
                if (blocking) {
                    const n = calls++
                    // Each reaction's second view is its final HEAD check. Hold the
                    // first view of each reaction, not the first reaction twice.
                    if (n === 0 || n === 2) {
                        reached[n / 2].resolve()
                        await release[n / 2].promise
                    }
                }
                return core.domain.view(...args)
            },
        },
    })
    const handle = await h.owner.register()
    await core.drive.enroll(facts())
    await h.owner.registration.hooks.preRender(facts())
    blocking = true
    const first = h.owner.registration.hooks.lifecycle({
        type: "retired",
        sessionID: SESSION,
        ids: [],
        reason: "content-changed",
    })
    await reached[0].promise
    const second = h.owner.registration.hooks.lifecycle({ type: "reconcile", sessionID: SESSION })
    release[0].resolve()
    await first
    await reached[1].promise
    let thirdDone = false
    const third = h.owner.registration.hooks
        .lifecycle({ type: "retired", sessionID: SESSION, ids: [], reason: "content-changed" })
        .then(() => {
            thirdDone = true
        })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(calls, 3, "two reads in the first reaction, then the held second; the third stays queued")
    assert.equal(thirdDone, false)
    let disposed = false
    const disposing = handle.dispose().then(() => {
        disposed = true
    })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(disposed, false, "disposal must await the newer reaction")
    release[1].resolve()
    await Promise.all([second, third, disposing])
    assert.equal(h.owner.sessions.size, 0)
})

test("M2b disposal owns every outstanding request delegate, not just the cold/lifecycle lane", async () => {
    for (const hook of ["preRender", "project", "floor", "prepared"] as const) {
        const entered = deferred(),
            release = deferred()
        let blocking = false,
            disposed = false,
            completed = false
        const work = async () => {
            if (!blocking) return
            entered.resolve()
            await release.promise
            completed = true
        }
        const h = ownerHarness({
            hooks: {
                preRender: async () => {
                    if (hook === "preRender") await work()
                },
                project: async () => {
                    if (hook === "project") await work()
                    return { figure: 37, overTrigger: false }
                },
                floor: async () => {
                    if (hook === "floor") await work()
                    return {}
                },
                prepared: async () => {
                    if (hook === "prepared") await work()
                },
            },
        })
        const handle = await h.owner.register()
        await h.core.drive.enroll(facts())
        await h.owner.registration.hooks.preRender(facts())
        blocking = true
        const callbacks = {
            preRender: () => h.owner.registration.hooks.preRender(facts()),
            project: () =>
                h.owner.registration.hooks.project({
                    ...facts(),
                    assistantMessageID: "msg_attempt" as any,
                    attempt: 0,
                    request: {} as any,
                    sources: new Map(),
                }),
            floor: () =>
                h.owner.registration.hooks.floor({
                    sessionID: SESSION,
                    revision: 0,
                    mode: "prepare",
                    projected: 100,
                    tailSeq: 7,
                }),
            prepared: () =>
                h.owner.registration.hooks.prepared({
                    sessionID: SESSION,
                    assistantMessageID: "msg_attempt" as any,
                    attempt: 0,
                    revision: 0,
                    boundary: "latest",
                    population: { boundary: 0, skipped: [] },
                    intervals: [],
                    request: {} as any,
                }),
        }
        const running = callbacks[hook]()
        await entered.promise
        const closing = handle.dispose().then(() => {
            disposed = true
        })
        await new Promise((resolve) => setImmediate(resolve))
        assert.equal(disposed, false, `${hook} must settle before disposal`)
        release.resolve()
        await Promise.all([running, closing])
        assert.equal(completed, true)
        assert.equal(h.owner.sessions.size, 0)
    }
})

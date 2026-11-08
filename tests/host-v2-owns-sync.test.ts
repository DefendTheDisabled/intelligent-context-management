import assert from "node:assert/strict"
import { test } from "node:test"
import type { Session } from "@opencode/schema/session"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { facts, SESSION } from "../.c0/packages/core/test/acf/context/suite"
import { HOOK_BUDGETS } from "../.c0/packages/plugin/src/promise/acf-context"
import { defaultConfig, deepCloneConfig } from "../lib/config"
import { createIcmV2Owner } from "../lib/host/v2/owner"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import type { ContextDomain } from "../lib/host/v2/owner-contract"
import { initialRows } from "./host-v2-services-fixture"

// CP-ocp-097 Q-AR/Q-AS at C0 91c3041c43: Core takes a plain owns answer, and a late one counts
// only on the enrollment path. ICM's owns is synchronous, so it answers in Core's own turn.

const PARENT = "ses_owns_sync_parent" as Session.ID
const thenable = (value: unknown) =>
    (typeof value === "object" || typeof value === "function") && value !== null && typeof (value as any).then === "function"

function owner(context: ContextDomain, disabledAgents: string[] = []) {
    const config = deepCloneConfig(defaultConfig)
    config.snapshots = "off"
    config.contextAwareness.disabledAgents = disabledAgents
    const lookups = { count: 0 }
    const created = createIcmV2Owner({ context }, {
        config, enrollmentReady: () => true,
        isSubagent: async () => { lookups.count++; throw new Error("owns must not look up parentage") },
        reader: { restore: async () => {}, operationsSurvive: async (_id, ops) => ops.map(() => true) },
        hooks: FOUNDATION_OWNER.hooks, invalidatePlaceholders() {}, queueDropped() {}, log() {},
    })
    return { ...created, lookups }
}

/** Core's own mock-clock lateness: the clock passes owns' budget while ICM's answer is computed. */
function late(core: ReturnType<typeof createFake>, clock: { value: number; calls: number }): ContextDomain {
    return {
        ...core.domain,
        register: (input) => core.domain.register({
            ...input,
            owns: (...args) => {
                clock.calls++
                const answer = input.owns(...args)
                clock.value += HOOK_BUDGETS.owns + 1
                return answer
            },
        }),
    }
}

test("owns returns a plain boolean in all three cases, with no parentage lookup", () => {
    const core = createFake([], { sessionID: SESSION })
    const plain = owner(core.domain)
    const excluding = owner(core.domain, [facts().agent])
    const cases = [
        { candidate: plain, parentID: PARENT, expected: true, name: "an agent not in disabledAgents" },
        { candidate: excluding, parentID: PARENT, expected: false, name: "a disabled agent's subagent" },
        { candidate: excluding, parentID: undefined, expected: true, name: "a primary switched to a disabled name" },
    ]
    for (const { candidate, parentID, expected, name } of cases) {
        const answer = candidate.registration.owns(SESSION, facts().agent, facts().model, { parentID })
        assert.equal(thenable(answer), false, `${name}: not a promise`)
        assert.equal(answer, expected, name)
    }
    assert.equal(plain.lookups.count + excluding.lookups.count, 0, "owns never reads parentage itself")
})

test("owns is total: absent facts from a Core before Q-AS count as a primary, never a throw", () => {
    const core = createFake([], { sessionID: SESSION })
    const excluding = owner(core.domain, [facts().agent])
    let answer: unknown
    assert.doesNotThrow(() => { answer = excluding.registration.owns(SESSION, facts().agent, facts().model, undefined as never) })
    assert.equal(answer, true)
    assert.equal(excluding.lookups.count, 0)
})

test("the minimal declining owner returns a plain false", () => {
    const answer = FOUNDATION_OWNER.owns()
    assert.equal(thenable(answer), false)
    assert.equal(answer, false)
})

test("a late ICM answer on the enrollment path is used and cached, including a subagent decline", async () => {
    for (const subagent of [false, true]) {
        const clock = { value: 0, calls: 0 }
        const core = createFake(initialRows(), { sessionID: SESSION, now: () => clock.value, parentID: subagent ? PARENT : undefined })
        const candidate = owner(late(core, clock), [facts().agent])
        const handle = await candidate.register()
        try {
            assert.equal(await core.drive.enroll(facts()), !subagent, "the late enrollment answer is used")
            assert.deepEqual(core.drive.status(),
                { ...core.drive.status(), enrolled: !subagent, mode: subagent ? "native" : "managed", status: "active" })
            const accepted = core.drive.snapshot()
            await core.drive.enroll(facts())
            assert.equal(clock.calls, 1, "the late answer is cached, including a decline")
            assert.deepEqual(core.drive.snapshot(), accepted, "the cached answer does not enroll or hand over again")
            assert.deepEqual(core.drive.warnings(), [{ hook: "owns", budget: HOOK_BUDGETS.owns }])
            assert.equal(candidate.lookups.count, 0)
        } finally { await handle.dispose() }
    }
})

test("a late ICM answer in an enrolled session is discarded, uncached, and never hands it over", async () => {
    for (const subagent of [false, true]) {
        const clock = { value: 0, calls: 0 }
        const core = createFake(initialRows(), { sessionID: SESSION, now: () => clock.value, parentID: subagent ? PARENT : undefined })
        const first = await owner(core.domain).register()
        try {
            assert.equal(await core.drive.enroll(facts()), true, "enrolled in budget")
            // A replacement registration clears Core's answer cache, so Core asks again, late.
            const candidate = owner(late(core, clock), [facts().agent])
            const handle = await candidate.register()
            try {
                const before = core.drive.snapshot()
                assert.equal(await core.drive.enroll(facts()), false, "a late answer in an enrolled session is no answer")
                assert.deepEqual(core.drive.snapshot(), before, "a late decline never hands the session over")
                assert.deepEqual(core.drive.status(), { ...core.drive.status(), enrolled: true, mode: "managed", status: "active" })
                assert.deepEqual(core.drive.warnings(), [{ hook: "owns", budget: HOOK_BUDGETS.owns }])
                await core.drive.enroll(facts())
                assert.equal(clock.calls, 2, "the discarded answer was not cached")
            } finally { await handle.dispose() }
        } finally { await first.dispose() }
    }
})

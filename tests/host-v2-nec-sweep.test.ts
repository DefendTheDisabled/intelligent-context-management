/** C-33 `/icm sweep` on v2 (`lib/host/v2/sweep.ts`) over the actual C0 services composition.
 * v1's selection and report come from the pinned v1 checkout's own `handleSweepCommand`
 * (ICM_V1_PHASE_ORACLE); the token figure is the one disclosed difference: v2 reports the
 * accounting kernel's credit for the accepted application, v1 its own estimate. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { execFileSync } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { SESSION } from "../.c0/packages/core/test/acf/context/suite"
import { harness, row, body, initialRows } from "./host-v2-services-fixture"
import { runNativeSweep } from "../lib/host/v2/sweep"
import { CorePreInstallRefusal } from "../lib/host/v2/records/errors"
import { decodeIcmV2State } from "../lib/host/v2/state"
import { v1OracleSkip, v1PhaseOracle } from "./v1-phase-oracle"

const V1_PIN = "92e6c4f4528ee08ebfd58f9c5d9dd90db4ef6d8e"
// v1's decline text is an immutable blob at V1_PIN, read from this repository's own history; only
// v1Session runs v1 code, and it needs the oracle checkout.
const REPO = fileURLToPath(new URL("..", import.meta.url))
const tokensLine = /^Tokens managed: ~[\d,]+$/m

/** v1's own sweep over v1 state it keeps across runs, as v1's session map keeps it. */
async function v1Session(config: any) {
    const root = v1PhaseOracle()
    assert.equal(execFileSync("git", ["diff", V1_PIN, "--", "lib", "tests/ordinary-epoch-fixture.ts"],
        { cwd: root, encoding: "utf8" }).trim(), "", "the oracle must match pinned v1")
    const load = (path: string) => import(pathToFileURL(`${root}/${path}`).href)
    const [{ handleSweepCommand }, { createSessionState }, epoch] = await Promise.all([
        load("lib/commands/sweep.ts"), load("lib/state/state.ts"), load("tests/ordinary-epoch-fixture.ts")])
    const state = createSessionState()
    state.sessionId = SESSION
    const logger = { debug() {}, info() {}, warn() {}, error() {} }
    return Object.assign(async (messages: any[], args: string[] = []) => {
        const copy = structuredClone(messages)
        // v1's own owning-currency fixture path, as v1's sweep suites use it; it binds v1's reading only.
        const owner = [...copy].reverse().find((message) => message.info.role === "assistant")
        owner.info.providerID = epoch.TEST_EXACT_READING.providerId
        owner.info.modelID = epoch.TEST_EXACT_READING.modelId
        await epoch.establishExactOwningCurrency(state, [owner.info.id], epoch.TEST_EXACT_READING)
        const sent: string[] = []
        await handleSweepCommand({
            client: { session: { messages: async () => ({ data: copy }),
                prompt: async ({ body }: any) => { sent.push(body.parts[0].text) } } },
            state, config, logger, sessionId: SESSION, messages: copy, args, workingDirectory: "C:/repo",
        })
        assert.equal(sent.length, 1)
        return sent[0]
    }, { state })
}

const sweep = (h: Awaited<ReturnType<typeof harness>>, args: string[] = [], bridge = h.services.toolBridge) =>
    runNativeSweep({ sessionID: SESSION, live: h.owner.sessions.get(SESSION)!.policy!, args, config: h.config,
        logger: h.logger, workingDirectory: "C:/repo", bridge })

test("C-33 native sweep: v1's selection and report, one operator-authored Core commit, the kernel's credit installed", { skip: v1OracleSkip() }, async () => {
    const h = await harness()
    try {
        await h.prepare()
        const live = h.owner.sessions.get(SESSION)!.policy!
        const messages = (await h.services.toolBridge.readPolicyView(SESSION)).rawMessages
        const v1 = await v1Session(h.config)
        const expected = await v1(messages)
        const before = { total: live.stats.totalManageTokens, commits: h.commits.length }
        const report = await sweep(h)
        assert.equal(report.replace(tokensLine, "Tokens managed: ~N"), expected.replace(tokensLine, "Tokens managed: ~N"))
        assert.match(expected, /Swept 1 tool\(s\) since the previous user message/, "the oracle actually swept")
        assert.equal(h.commits.length, before.commits + 1, "one Core commit")
        const commit = h.commits.at(-1)!
        assert.deepEqual(commit.author, { kind: "operator" })
        assert.ok(commit.records.some((record: any) => record.target?.callID === "call_read"), "the swept output")
        const credit = Number(/~([\d,]+)/.exec(report)![1].replace(/,/g, ""))
        assert.ok(credit > 0)
        assert.equal(live.stats.totalManageTokens, before.total + credit, "the reported credit is the installed credit")
        assert.ok(live.outputAuthority.outputs.revisions["call_read"], "the accepted product is installed in place")
        const view = await h.core.domain.view(SESSION, { presented: false, bodies: true })
        assert.ok(view.records.some((entry: any) => !entry.retired && entry.record?.target?.callID === "call_read"))
        const again = await sweep(h)
        assert.equal(again, await v1(messages), "a second sweep finds nothing new, as v1's does")
        assert.equal(h.commits.length, before.commits + 1, "and writes nothing")
    } finally {
        await h.close()
    }
})

test("C-33 native sweep: the accepted application's credit, not the prepared estimate, is reported and installed", async (t) => {
    const h = await harness()
    try {
        await h.prepare()
        const live = h.owner.sessions.get(SESSION)!.policy!
        const real = h.services.toolBridge
        const seen: { estimate?: number; accepted?: number } = {}
        const shifted = {
            readPolicyView: real.readPolicyView,
            commitPolicyGraph: async (input: Parameters<typeof real.commitPolicyGraph>[0]) => {
                seen.estimate = input.effects.credit
                const accepted = await real.commitPolicyGraph(input)
                if (!accepted) return accepted
                seen.accepted = accepted.effects.credit
                // A kernel answer that differs from the estimate, so the two cannot be confused.
                return { ...accepted, effects: { ...accepted.effects, credit: accepted.effects.credit + 7 } }
            },
        }
        const before = live.stats.totalManageTokens
        const report = await sweep(h, [], shifted as typeof real)
        assert.ok(seen.estimate! > 0 && seen.accepted! > 0)
        t.diagnostic(`estimate ${seen.estimate}, kernel ${seen.accepted} (equal in this fixture; shifted by 7 here)`)
        const reported = Number(/~([\d,]+)/.exec(report)![1].replace(/,/g, ""))
        assert.equal(reported, seen.accepted! + 7)
        assert.equal(live.stats.totalManageTokens, before + seen.accepted! + 7)
    } finally {
        await h.close()
    }
})

// N-5. Pinned v1's sweep folds its credit: counter 0, total + credit (V `lib/commands/sweep.ts:536-538`).
// The caller's estimate is understated here by a consistent 7 (its folded total and its credit both), so
// the kernel's credit exceeds it: the saved statistics must still be v1's folded form, equal to live.
test("N-5 native sweep: an estimate short of the kernel's credit still saves v1's folded stats, equal to live", { skip: v1OracleSkip() }, async () => {
    const h = await harness()
    try {
        await h.prepare()
        const live = h.owner.sessions.get(SESSION)!.policy!
        const messages = (await h.services.toolBridge.readPolicyView(SESSION)).rawMessages
        const v1 = await v1Session(h.config), v1Before = { ...v1.state.stats }
        const v1Credit = Number(/~([\d,]+)/.exec(await v1(messages))![1].replace(/,/g, ""))
        assert.ok(v1Credit > 0)
        assert.deepEqual([v1.state.stats.manageTokenCounter, v1.state.stats.totalManageTokens],
            [0, v1Before.totalManageTokens + v1Before.manageTokenCounter + v1Credit], "pinned v1 folds its credit")
        const real = h.services.toolBridge, before = { ...live.stats }
        let estimate: number | undefined
        const understated = { readPolicyView: real.readPolicyView,
            commitPolicyGraph: async (input: Parameters<typeof real.commitPolicyGraph>[0]) => {
                estimate = input.effects.credit - 7
                const projected = Object.assign(Object.create(Object.getPrototypeOf(input.projected)), input.projected,
                    { stats: { ...input.projected.stats, totalManageTokens: input.projected.stats.totalManageTokens - 7 } })
                return real.commitPolicyGraph({ ...input, projected, effects: { ...input.effects, credit: estimate } })
            } }
        const credit = Number(/~([\d,]+)/.exec(await sweep(h, [], understated as typeof real))![1].replace(/,/g, ""))
        assert.equal(credit, v1Credit, "the kernel's credit equals v1's in this fixture")
        assert.ok(credit > estimate!, "and exceeds the understated estimate")
        const saved = decodeIcmV2State((await h.core.domain.view(SESSION, { presented: false })).state).stats
        assert.deepEqual([live.stats.manageTokenCounter, live.stats.totalManageTokens],
            [0, before.totalManageTokens + before.manageTokenCounter + credit], "live: v1's folded form with the kernel's credit")
        assert.deepEqual([saved.manageTokenCounter, saved.totalManageTokens], [live.stats.manageTokenCounter, live.stats.totalManageTokens],
            "saved equals live")
    } finally {
        await h.close()
    }
})

test("C-33 native sweep: a call in the running step is left out and reported, never targeted", async () => {
    const h = await harness()
    try {
        await h.prepare()
        // A new step starts after the accepted reading and runs a tool; its row is not settled.
        const running = row(h.core.drive.snapshot().clock + 1, "running", "assistant", { content: [{ type: "tool",
            id: "call_live", name: "read", state: { status: "completed", input: { path: "live.ts" },
                content: [{ type: "text", text: body }] }, time: { created: 400, completed: 401 } }] })
        ;(running.message as any).time = { created: 400 }
        h.core.drive.append(running)
        const before = h.commits.length
        const report = await sweep(h)
        assert.match(report, /1 in the running step/)
        assert.equal(h.commits.length, before + 1)
        const targets = h.commits.at(-1)!.records.map((record: any) => record.target?.callID)
        assert.ok(targets.includes("call_read"))
        assert.equal(targets.includes("call_live"), false)
    } finally {
        await h.close()
    }
})

test("C-33 native sweep: an unfinished row before a newer user row is still left out; settled targets commit", async () => {
    const h = await harness()
    try {
        await h.prepare()
        // The unfinished assistant row sits BEFORE the operator's bound (a newer user row), so
        // the bound alone would admit its completed output and Core would refuse the whole batch.
        const running = row(h.core.drive.snapshot().clock + 1, "running", "assistant", { content: [{ type: "tool",
            id: "call_live", name: "read", state: { status: "completed", input: { path: "live.ts" },
                content: [{ type: "text", text: body }] }, time: { created: 400, completed: 401 } }] })
        ;(running.message as any).time = { created: 400 }
        h.core.drive.append(running)
        h.core.drive.append(row(h.core.drive.snapshot().clock + 1, "later", "user", { text: "and now this" }))
        const before = h.commits.length
        const report = await sweep(h, ["2"])
        assert.match(report, /1 in the running step/)
        assert.equal(h.commits.length, before + 1, "the settled target still commits")
        const commit = h.commits.at(-1)!
        const targets = commit.records.map((record: any) => record.target?.callID)
        assert.ok(targets.includes("call_read"))
        assert.equal(targets.includes("call_live"), false)
        const view = await h.core.domain.view(SESSION, { presented: false, bodies: true })
        assert.ok(view.records.some((entry: any) => !entry.retired && entry.record?.target?.callID === "call_read"),
            "Core accepted the batch")
    } finally {
        await h.close()
    }
})

test("C-33 native sweep: no established ordinary epoch declines with v1's text before any write", async () => {
    const rows = [...initialRows(), row(4, "running", "assistant", { content: [{ type: "text", text: "working" }] })]
    ;(rows[3].message as any).time = { created: 400 } // the newest step has not settled
    const h = await harness(undefined, { rows })
    try {
        await h.prepare()
        const live = h.owner.sessions.get(SESSION)!.policy!
        assert.equal(live.ordinaryCounterEpoch, null, "precondition: no reading has established an epoch")
        const v1Text = execFileSync("git", ["show", `${V1_PIN}:lib/commands/sweep.ts`],
            { cwd: REPO, encoding: "utf8" })
        const before = h.commits.length
        assert.equal(await sweep(h), /"(Nothing swept: the current request has no accepted provider reading[^"]*)"/.exec(v1Text)![1])
        assert.equal(h.commits.length, before)
    } finally {
        await h.close()
    }
})

test("C-33 native sweep: a kernel refusal reports v1's no-reading text or the refusal and changes nothing", async () => {
    const h = await harness()
    try {
        await h.prepare()
        const live = h.owner.sessions.get(SESSION)!.policy!
        const snapshot = structuredClone({ stats: live.stats, outputs: live.outputAuthority })
        const refusing = (message: string) => ({
            readPolicyView: h.services.toolBridge.readPolicyView,
            commitPolicyGraph: async () => { throw new CorePreInstallRefusal(`ICM application valuation failed: Error: ${message}`) },
        })
        // v1's decline text, read from v1's own sweep command.
        const v1Text = execFileSync("git", ["show", `${V1_PIN}:lib/commands/sweep.ts`],
            { cwd: REPO, encoding: "utf8" })
        const noReading = /"(Nothing swept: the current request has no accepted provider reading[^"]*)"/.exec(v1Text)
        assert.ok(noReading)
        const before = h.commits.length
        assert.equal(await sweep(h, [], refusing("ICM application has no usable reading/prepared scope; retain the queue")),
            noReading[1])
        assert.equal(await sweep(h, [], refusing("boom")),
            "Nothing swept: ICM application valuation failed: Error: boom")
        assert.equal(h.commits.length, before)
        assert.deepEqual(structuredClone({ stats: live.stats, outputs: live.outputAuthority }), snapshot)
    } finally {
        await h.close()
    }
})

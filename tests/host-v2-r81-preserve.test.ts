// R81a preliminary proof: executable pinned-v1 S7 and a TEST-ONLY Core keepOnly projection.
// This does not install or certify v2 policy-view marking, floor pricing, or R81b/c.
import assert from "node:assert/strict"
import { after, test } from "node:test"
import { execFileSync } from "node:child_process"
import { registerHooks } from "node:module"
import { dirname, relative, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import ts from "typescript"
import { createFake } from "../.c0/packages/core/test/acf/context/fake"
import { SESSION, decodeRow, facts } from "../.c0/packages/core/test/acf/context/suite"
import type { StoredRow } from "../.c0/packages/plugin/src/promise/acf-context"
import { FOUNDATION_OWNER } from "../lib/host/v2/capability"
import { mapRows } from "../lib/host/v2/evidence"
import * as retainedState from "../lib/state/state"
import * as retainedConfig from "../lib/config"
import * as retainedRefs from "./message-refs-fixture"
import * as retainedQueue from "../lib/state/staged-queue"
import * as retainedBind from "../lib/state/bind"
import * as retainedCompression from "../lib/state/current-compression"
import * as retainedRender from "../lib/messages/apply-management"
import * as retainedCompress from "../lib/tools/compress"
import * as retainedOrdinary from "../lib/state/ordinary-accounting"
import * as retainedOverflow from "../lib/messages/overflow-protection"
import * as retainedSiblings from "../lib/messages/certified-closure-valuation"
import * as retainedEpoch from "./ordinary-epoch-fixture"

const V1_PIN = "92e6c4f4528ee08ebfd58f9c5d9dd90db4ef6d8e"
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const logger: any = { debug() {}, info() {}, warn() {}, error() {}, forSession: () => logger }
type Engine = Record<string, any>
const retained: Engine = Object.assign(
    {}, retainedState, retainedConfig, retainedRefs, retainedQueue, retainedBind,
    retainedCompression, retainedRender, retainedCompress, retainedOrdinary,
    retainedOverflow, retainedSiblings, retainedEpoch,
)

/** No checkout/export, filesystem source substitution, generated prompts, or dependencies.
 * Each oracle module executes the exact pinned Git blob, transpiled only to erase TS.
 * The one excluded surface is tool-description text; it supplies no policy/bind/render value.
 */
let oracle: Promise<Engine> | undefined
function pinnedV1(): Promise<Engine> {
    return oracle ??= (async () => {
        assert.equal(process.env.ICM_TEST_XDG_ISOLATED, "1", "xdg-isolate preload required")
        const blobs = new Map<string, string | null>()
        const blob = (name: string): string | null => {
            assert.ok(
                /^(lib\/|tests\/ordinary-epoch-fixture\.ts$)/.test(name) &&
                    !name.split("/").some((part) => part === ".." || part.startsWith(".env")),
                `oracle source outside the admitted pinned modules: ${name}`,
            )
            if (!blobs.has(name)) {
                try {
                    blobs.set(name, execFileSync("git", ["show", `${V1_PIN}:${name}`], {
                        cwd: ROOT, encoding: "utf8", stdio: "pipe", maxBuffer: 8 * 1024 * 1024,
                    }))
                } catch {
                    blobs.set(name, null)
                }
            }
            return blobs.get(name)!
        }
        const tagged = (name: string) => {
            const url = pathToFileURL(resolve(ROOT, name))
            url.searchParams.set("r81-v1", V1_PIN)
            return url.href
        }
        const isPinned = (url?: string) => url?.includes(`r81-v1=${V1_PIN}`) === true
        const nameOf = (url: string) => relative(ROOT, fileURLToPath(url)).replaceAll("\\", "/")
        const hook = registerHooks({
            resolve(specifier, context, next) {
                if (isPinned(specifier)) return { url: specifier, shortCircuit: true }
                if (!isPinned(context.parentURL)) return next(specifier, context)
                if (!specifier.startsWith("."))
                    return next(specifier, { ...context, parentURL: import.meta.url })
                const name = nameOf(new URL(specifier, context.parentURL).href)
                const candidates = /\.tsx?$/.test(name) ? [name]
                    : name.endsWith(".js") ? [name.replace(/\.js$/, ".ts"), name]
                    : [`${name}.ts`, `${name}/index.ts`]
                // `git show rev:directory` succeeds with a tree listing, not executable source.
                for (const candidate of candidates)
                    if (blob(candidate) !== null) return { url: tagged(candidate), shortCircuit: true }
                throw new Error(`unresolved pinned-v1 import: ${name}`)
            },
            load(url, context, next) {
                if (!isPinned(url)) return next(url, context)
                const name = nameOf(url)
                const source = name === "lib/prompts/index.ts"
                    ? 'export const loadPrompt = () => ""'
                    : blob(name)
                assert.notEqual(source, null, `missing pinned module: ${name}`)
                return {
                    format: "module", shortCircuit: true,
                    source: ts.transpileModule(source!, {
                        fileName: name,
                        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
                    }).outputText,
                }
            },
        })
        after(() => hook.deregister())
        const modules = await Promise.all([
            "lib/state/state.ts", "lib/config.ts", "lib/message-ids.ts",
            "lib/state/staged-queue.ts", "lib/state/bind.ts",
            "lib/state/current-compression.ts", "lib/messages/apply-management.ts",
            "lib/tools/compress.ts", "lib/state/ordinary-accounting.ts",
            "lib/messages/overflow-protection.ts", "lib/messages/certified-closure-valuation.ts",
            "tests/ordinary-epoch-fixture.ts",
        ].map((name) => import(tagged(name))))
        // These must be real Git-loaded functions, not the retained module graph in disguise.
        const result: Engine = Object.assign({}, ...modules)
        assert.notEqual(result.createCompressTool, retained.createCompressTool)
        assert.notEqual(result.bindPreparedQueue, retained.bindPreparedQueue)
        assert.notEqual(result.applyManagement, retained.applyManagement)
        return result
    })()
}

const mid = (name: string) => `msg_r81_${name}` as StoredRow["message"]["id"]
const model = { providerID: "test", id: "model" }
const usage = { input: 9999, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }
const SUMMARY = "R81 S7: established result, rationale, and the remaining question."
function row(seq: number, name: string, type: string, extra: object): StoredRow {
    return { seq, message: decodeRow({
        id: mid(name), type, time: { created: seq * 100 },
        ...(type === "assistant" ? { agent: "build", model, time: { created: seq * 100, completed: seq * 100 + 1 } } : {}),
        ...extra,
    }) }
}
const textRow = (seq: number, name: string) => row(seq, name, "assistant", {
    content: [{ type: "text", text: `${name} evidence and rationale. `.repeat(80) }],
})
const callRow = (seq: number, name: string, tool: string, input: object) => row(seq, name, "assistant", {
    tokens: usage,
    content: [{ type: "tool", id: `call_${name}`, name: tool,
        time: { created: seq * 100, completed: seq * 100 + 1 },
        state: { status: "completed", input, content: [{ type: "text", text: "fixture receipt" }] },
    }],
})

async function coreView(rows: StoredRow[]) {
    const core = createFake(rows, { sessionID: SESSION })
    await core.domain.register({ ...FOUNDATION_OWNER, owns: async () => true, labels: null })
    await core.drive.enroll(facts())
    const view = await core.domain.view(SESSION, { presented: false, bodies: true })
    const mapped = mapRows(SESSION, rows.map((entry) => entry.message) as any, view.rows)
    return { core, view, mapped }
}

/** TEST-ONLY bridge into v1's existing whole-message preserve selector. It reads only Core's
 * supplied row classification, not metadata, type guesses, user protection, or an invented flag.
 * The following production writer must integrate this evidence at policy-view/stage/bind source;
 * passing this scaffold is deliberately NOT a claim that readPolicyView already does so.
 */
function s7PreserveRefs(view: Awaited<ReturnType<typeof coreView>>["view"], state: any, ids: string[]) {
    const inRange = new Set(ids)
    return view.rows.flatMap((entry) => {
        if (!entry.keepOnly || !inRange.has(entry.id)) return []
        const ref = state.messageRefs.byRawId.get(entry.id)
        assert.equal(typeof ref, "string", "mapped keep-only row has its real v1 address")
        return [ref as string]
    })
}

let serial = 0
async function harness(engine: Engine, source: any[], protectedUsers = true) {
    const raw = structuredClone(source), state = engine.createSessionState()
    const sessionID = `ses_r81_fixture_${++serial}`
    for (const message of raw) {
        message.info.sessionID = sessionID
        if (message.info.role === "user") Object.assign(message.info, {
            agent: "build", model: { providerID: "test", modelID: "model" },
        })
        for (const part of message.parts) part.sessionID = sessionID
    }
    Object.assign(state, { sessionId: sessionID, agentName: "build", modelContextLimit: 20000, modelInputLimit: 20000 })
    await engine.checkSession(state, logger, raw)
    Object.assign(state.contextAwareness, {
        activated: true, managementPhaseActive: true, lastTokenCount: 10000, usableCapacity: 20000,
    })
    const identity = { providerId: "test", modelId: "model", apiModelId: "test-api" }
    await engine.establishExactOwningCurrency(state,
        raw.filter((message: any) => message.info.role === "assistant").map((message: any) => message.info.id), identity)
    engine.establishExactAcceptedReading(state, raw.find((message: any) => message.info.id === mid("execute")), identity)
    engine.assignMessageRefs(state, raw)
    const config = structuredClone(engine.defaultConfig)
    config.manageNotification = "off"
    config.contextAwareness.stepProtection = 0
    config.stepProtection.enabled = false
    config.tools.settings.appliedCallPlaceholders = false
    config.protectedUserMessages = protectedUsers
    assert.deepEqual(config.tools.compress.protectedTools, [])
    assert.deepEqual(config.tools.settings.protectedTools, [])
    const client = {
        session: { messages: async () => ({ data: structuredClone(raw) }) },
        tui: { showToast: async () => { throw new Error("unexpected notification") } },
    }
    const context: any = { client, config, logger, workingDirectory: "", getState: () => state }
    return {
        engine, state, config, raw,
        stage: (args: object) => engine.createCompressTool(context).execute(args, {
            sessionID, messageID: mid("stage"), callID: "call_stage",
        }),
        apply() {
            const snapshot = engine.deriveCurrentCompressionSnapshot(state, raw)
            const prepared = engine.prepareStagedQueue(state, raw, logger,
                engine.measureMessageTokensFor(state, snapshot.view.omittedMessageIds))
            const key = engine.resolveAuthoredKey(raw, mid("execute"), "execute-management", "call_execute")
            assert.ok(key, "the actual execute part supplies the commit boundary")
            const counter = engine.activeOrdinaryCounter(state)
            const valuation = {
                countSummaryTokens: (value: string) => engine.countBody(counter, value),
                valueCertifiedSiblings: engine.createCertifiedSiblingValuer(state, raw),
            }
            const bound = engine.bindPreparedQueue({ state, messages: raw, prepared,
                currency: engine.resolveQueueCurrencyIdentity(state, config, raw),
                commitBoundary: engine.toolCallBoundaryFromKey(key), ...valuation,
                path: "execute-management", logger,
            })
            assert.ok(bound, "a real exact bind, never a constructed expected graph or legacy fallback")
            const ready = engine.prepareDegradedCommitCandidate(state, prepared, bound)
            const effects = engine.valueQueueApplication(ready, bound, valuation, logger)
            engine.installStagedQueue(state, ready, bound, effects, logger)
            const rendered = structuredClone(raw)
            const presented = engine.applyManagement(state, logger, config, rendered)
            assert.equal(presented.suppressedBlockIds.size, 0)
            return { bound, rendered, presented }
        },
    }
}

function mixedRows(kind: "synthetic" | "user" | "location-switched" = "synthetic", newerGoal = false) {
    const kept = kind === "location-switched"
        ? row(2, "kept", kind, { location: { directory: "C:/fixture" } })
        : row(2, "kept", kind, { text: "Keep this exact goal and its rationale.", metadata: { source: "goal", goalID: "g1" } })
    return [
        row(0, "kickoff", "user", { text: "Goal kickoff", metadata: { source: "goal", goalID: "g1" } }),
        textRow(1, "before"), kept, textRow(3, "after"),
        row(4, "instruction", "user", { text: "Consolidate the completed work." }),
        callRow(5, "stage", "compress", {}), callRow(6, "execute", "execute-management", {}),
        ...(newerGoal ? [row(7, "new_goal", "synthetic", { text: "New goal", metadata: { source: "goal", goalID: "g1" } })] : []),
    ]
}
const nativeSource = (messages: any[]) => messages.map(({ host: _host, ...message }) => message)
const renderedShape = (messages: any[]) => messages.map((message) => ({
    id: message.info.id.startsWith("msg_icm_summary_") ? "block" : message.info.id,
    parts: message.parts.map((part: any) => ({
        type: part.type, ...(part.text === undefined ? {} : { text: part.text }),
        ...(part.type === "tool" ? { callID: part.callID, tool: part.tool, state: structuredClone(part.state) } : {}),
    })),
}))

test("R81a Core classifies keep-only rows; current mapping distinguishes SDK rows from pass-through", async () => {
    const rows = [
        row(0, "system", "system", { text: "Instructions" }),
        row(1, "date", "system", { text: "Date is now 2026-11-01." }),
        row(2, "agent", "agent-switched", { agent: "build" }),
        row(3, "model", "model-switched", { model }),
        row(4, "location", "location-switched", { location: { directory: "C:/fixture" } }),
        row(5, "checkpoint", "compaction", { status: "completed", reason: "manual", summary: "Prior summary" }),
        row(6, "running_checkpoint", "compaction", { status: "running", reason: "auto", summary: "" }),
        row(7, "g1_first", "synthetic", { text: "Kickoff", metadata: { source: "goal", goalID: "g1" } }),
        row(8, "g1_middle", "synthetic", { text: "Old goal", metadata: { source: "goal", goalID: "g1" } }),
        row(9, "g1_new", "synthetic", { text: "New goal", metadata: { source: "goal", goalID: "g1" } }),
        row(10, "g2_only", "user", { text: "Second goal", metadata: { source: "goal", goalID: "g2" } }),
    ]
    const { view, mapped } = await coreView(rows)
    const kept = view.rows.filter((entry) => entry.keepOnly)
    assert.deepEqual(kept.map((entry) => entry.id), rows.filter((entry) => entry.message.id !== mid("g1_middle")).map((entry) => entry.message.id))
    const mappedIDs = new Set(mapped.messages.map((message) => message.info.id))
    assert.deepEqual(kept.filter((entry) => mappedIDs.has(entry.id)).map((entry) => entry.id),
        ["location", "checkpoint", "g1_first", "g1_new", "g2_only"].map(mid))
    assert.deepEqual(kept.filter((entry) => !mappedIDs.has(entry.id)).map((entry) => entry.id),
        ["system", "date", "agent", "model", "running_checkpoint"].map(mid))
    assert.equal(mapped.messages.find((message) => message.info.id === mid("checkpoint"))!.info.role, "assistant",
        "current summary mapping is a distinct R81 production integration surface, not a silently passed fix")
})

for (const [kind, protectedUsers] of [["synthetic", true], ["user", false], ["location-switched", false]] as const)
    test(`R81a mixed range: pinned-v1 S7 versus retained handler/bind/render (${kind}, user hold ${protectedUsers})`, async () => {
        const { view, mapped } = await coreView(mixedRows(kind))
        assert.equal(view.rows.find((entry) => entry.id === mid("kept"))!.keepOnly, true)
        const results: ReturnType<Awaited<ReturnType<typeof harness>>["apply"]>[] = []
        for (const engine of [await pinnedV1(), retained]) {
            const source = engine === retained ? mapped.messages : nativeSource(mapped.messages)
            const h = await harness(engine, source, protectedUsers)
            const selected = [mid("before"), mid("kept"), mid("after")]
            const preserve = s7PreserveRefs(view, h.state, selected)
            assert.deepEqual(preserve, [h.state.messageRefs.byRawId.get(mid("kept"))])
            const args = { topic: "R81 S7", content: {
                startId: h.state.messageRefs.byRawId.get(mid("before")),
                endId: h.state.messageRefs.byRawId.get(mid("after")), summary: SUMMARY,
            }, preserve }
            h.raw.find((message: any) => message.info.id === mid("stage")).parts.find((part: any) => part.type === "tool").state.input = args
            await h.stage(args)
            assert.equal(h.state.stagedOps.length, 1)
            const op = h.state.stagedOps[0]
            assert.deepEqual(op.outputAuthorityEvidence.messagePreserveIds, [mid("kept")])
            assert.deepEqual(op.manageableMessageIds, [mid("before"), mid("after")])
            assert.deepEqual(op.outputAuthorityEvidence.externalBases, [], "not user-configurable protection")
            const result = h.apply(), record = result.bound.compressRecords[0]
            assert.equal(result.bound.compressRecords.length, 1)
            for (const field of ["selectedSourceMessageIds", "removableMessageIds", "omittedMessageIds"])
                assert.deepEqual(record[field], [mid("before"), mid("after")], `${field}: keep-only never enters selection/D/O`)
            assert.deepEqual(record.retainedMessageIds, [], "whole-message preserve is outside topology; this field is compound-preserve parents")
            assert.deepEqual(record.preserveEvidence, [], "do not fabricate compound-call evidence for a whole preserved row")
            assert.equal(result.presented.view.omittedMessageIds.has(mid("kept")), false)
            assert.equal(result.presented.view.activeBlocks.size, 1)
            const kept = result.rendered.find((message: any) => message.info.id === mid("kept"))
            assert.deepEqual(kept, h.raw.find((message: any) => message.info.id === mid("kept")), "kept row's real bytes/parts stay in place")
            assert.deepEqual(renderedShape(result.rendered).map((message) => message.id),
                [mid("kickoff"), "block", mid("kept"), mid("instruction"), mid("stage"), mid("execute")])
            assert.ok(result.rendered.some((message: any) => message.parts.some((part: any) => part.text?.includes(SUMMARY))), "the bound block is actually presented")
            results.push(result)
        }
        assert.deepEqual(renderedShape(results[1].rendered), renderedShape(results[0].rendered), "retained rendering equals independently executed v1")
        for (const field of ["selectedSourceMessageIds", "removableMessageIds", "omittedMessageIds"])
            assert.deepEqual(results[1].bound.compressRecords[0][field], results[0].bound.compressRecords[0][field])
    })

test("R81a confusable old goal: same goal metadata, Core keepOnly false, genuinely removable", async () => {
    const { view, mapped } = await coreView(mixedRows("synthetic", true))
    assert.equal(view.rows.find((entry) => entry.id === mid("kept"))!.keepOnly, false)
    assert.equal(view.rows.find((entry) => entry.id === mid("new_goal"))!.keepOnly, true)
    for (const engine of [await pinnedV1(), retained]) {
        const h = await harness(engine, nativeSource(mapped.messages))
        const preserve = s7PreserveRefs(view, h.state, [mid("before"), mid("kept"), mid("after")])
        assert.deepEqual(preserve, [], "do not recreate Core's classification by metadata.source")
        const args = { topic: "R81 control", content: {
            startId: h.state.messageRefs.byRawId.get(mid("before")),
            endId: h.state.messageRefs.byRawId.get(mid("after")), summary: SUMMARY,
        }, preserve }
        h.raw.find((message: any) => message.info.id === mid("stage")).parts.find((part: any) => part.type === "tool").state.input = args
        await h.stage(args)
        const { bound, rendered, presented } = h.apply()
        assert.ok(bound.compressRecords[0].removableMessageIds.includes(mid("kept")))
        assert.ok(bound.compressRecords[0].selectedSourceMessageIds.includes(mid("kept")))
        assert.ok(presented.view.omittedMessageIds.has(mid("kept")))
        assert.equal(rendered.some((message: any) => message.info.id === mid("kept")), false)
        assert.ok(rendered.some((message: any) => message.parts.some((part: any) => part.text?.includes(SUMMARY))))
    }
})

test("R81a original S7: real v1 marker-start plus preserved summary presents block before the kept checkpoint", async () => {
    const rows = [
        row(0, "kickoff", "user", { text: "Original goal" }),
        row(1, "kept", "compaction", { status: "completed", reason: "manual", summary: "The original checkpoint summary stays verbatim." }),
        textRow(2, "after"),
        row(3, "instruction", "user", { text: "Consolidate the later work, retaining the checkpoint." }),
        callRow(4, "stage", "compress", {}), callRow(5, "execute", "execute-management", {}),
    ]
    const { view, mapped } = await coreView(rows)
    assert.equal(view.rows.find((entry) => entry.id === mid("kept"))!.keepOnly, true)
    const results: any[] = []
    for (const engine of [await pinnedV1(), retained]) {
        const source = engine === retained ? structuredClone(mapped.messages) : nativeSource(mapped.messages)
        if (engine !== retained) {
            // Native v1's marker and As are separate stored messages; Core has one row.
            // This is an input-shape binding, not a manufactured compression graph.
            source.splice(1, 0, {
                info: { id: mid("marker"), role: "user", time: { created: 99 } },
                parts: [{ id: `${mid("marker")}#compaction`, messageID: mid("marker"), type: "compaction", auto: false }],
            })
        }
        const h = await harness(engine, source)
        const args = { topic: "R81 original S7", content: {
            startId: h.state.messageRefs.byRawId.get(mid(engine === retained ? "kept" : "marker")),
            endId: h.state.messageRefs.byRawId.get(mid("after")), summary: SUMMARY,
        }, preserve: s7PreserveRefs(view, h.state, [mid("kept"), mid("after")]) }
        h.raw.find((message: any) => message.info.id === mid("stage")).parts.find((part: any) => part.type === "tool").state.input = args
        await h.stage(args)
        assert.deepEqual(h.state.stagedOps[0].outputAuthorityEvidence.messagePreserveIds, [mid("kept")])
        const result = h.apply(), record = result.bound.compressRecords[0]
        assert.deepEqual(record.removableMessageIds, [mid("after")])
        assert.deepEqual(record.selectedSourceMessageIds, [mid("after")])
        assert.deepEqual(record.omittedMessageIds, [mid("after")])
        const shape = renderedShape(result.rendered)
        const block = shape.findIndex((message) => message.id === "block")
        const kept = shape.findIndex((message) => message.id === mid("kept"))
        assert.ok(block >= 0 && block < kept, "S7 block is actually shown before its kept checkpoint")
        assert.deepEqual(result.rendered[kept], h.raw.find((message: any) => message.info.id === mid("kept")))
        assert.ok(result.rendered[block].parts.some((part: any) => part.text?.includes(SUMMARY)))
        if (engine !== retained) {
            const marker = shape.findIndex((message) => message.id === mid("marker"))
            assert.ok(block < marker && marker < kept, "native S7: block, marker, summary")
        }
        const stagedInput = result.rendered.find((message: any) => message.info.id === mid("stage"))
            .parts.find((part: any) => part.type === "tool").state.input
        assert.deepEqual(stagedInput, args, "neither engine rewrites the real authored arguments")
        // Native v1 has the marker's additional ordinal. Compare its unchanged call input
        // by the declared checkpoint/after binding, not by unequal host-specific ref numbers.
        shape.find((message) => message.id === mid("stage"))!.parts.find((part: any) => part.type === "tool")!.state.input = {
            ...args, content: { ...args.content, startId: "checkpoint", endId: "after" }, preserve: ["checkpoint"],
        }
        // Remove only the explicit native-v1 marker binding for one-Core-row comparison.
        results.push(shape.filter((message) => message.id !== mid("marker")))
    }
    assert.deepEqual(results[1], results[0], "summary bytes and relative order match real v1 S7")
})

for (const count of [1, 2])
    test(`R81a STOP boundary: v1 refuses ${count === 1 ? "sole" : "all"}-kept range, no summary-only waiver`, async (t) => {
        const rows = mixedRows().filter((entry) => count === 1 || entry.message.id !== mid("before"))
        const { view, mapped } = await coreView(rows)
        for (const engine of [await pinnedV1(), retained]) {
            const h = await harness(engine, nativeSource(mapped.messages), false)
            const ids = count === 1 ? [mid("kept")] : [mid("kickoff"), mid("kept")]
            const args = { topic: "R81 empty removal", content: {
                startId: h.state.messageRefs.byRawId.get(ids[0]),
                endId: h.state.messageRefs.byRawId.get(ids.at(-1)), summary: SUMMARY,
            }, preserve: s7PreserveRefs(view, h.state, ids) }
            h.raw.find((message: any) => message.info.id === mid("stage")).parts.find((part: any) => part.type === "tool").state.input = args
            await assert.rejects(h.stage(args), /Nothing to compress in range — every message and tool output is retained/)
            assert.equal(h.state.stagedOps.length, 0)
            assert.equal(h.state.outputAuthority.records.length, 0)
            const rendered = structuredClone(h.raw)
            engine.applyManagement(h.state, logger, h.config, rendered)
            assert.equal(rendered.some((message: any) => message.info.id.startsWith("msg_icm_summary_")), false)
            for (const id of ids) assert.ok(rendered.some((message: any) => message.info.id === id))
        }
        t.diagnostic("STOP: pinned v1's empty-removal guard refuses this item. Principal decides any different agent-facing behavior.")
    })

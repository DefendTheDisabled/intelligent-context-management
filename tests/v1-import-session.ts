// Author: Partner-Opus 2026-11-08T19:08-06:00
/**
 * M3d test fixture: a v1 session the real host importer accepts (v1 schema shapes, `msg_`/`prt_`
 * IDs in storage order), managed by the real kernel tools exactly as cp054-production-fixture
 * drives them, with its sidecar written by the real v7 serializer. Synthetic; no session data.
 */
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { deepCloneConfig, defaultConfig } from "../lib/config.js"
import { createSessionState } from "../lib/state/state.js"
import { syncToolCache } from "../lib/state/tool-cache.js"
import { stepChronology } from "../lib/state/utils.js"
import { getSessionFilePath, snapshotPersistedSessionState } from "../lib/state/persistence.js"
import type { OrdinaryCounterRegistry } from "../lib/accounting/ordinary-body-counter.js"
import type { SessionState, WithParts } from "../lib/state/types.js"
import { createCompressTool, createExecuteTool, createDistillTool, createPruneTool, type KernelToolContext } from "./kernel-tool-context.js"
import { writeV7Sidecar } from "./v7-sidecar-writer.js"
import { LEGACY_MANAGED_PROTECTION } from "./legacy-protection-fixture.js"
import { assignMessageRefs } from "./message-refs-fixture.js"
import {
    TEST_EXACT_READING,
    establishTestOrdinaryEpoch,
    establishExactAcceptedReading,
    establishExactOwningCurrency,
} from "./ordinary-epoch-fixture.js"
import { v1RowsFrom } from "./v1-import-harness.js"

const identity = TEST_EXACT_READING
const tokens = (input: number) => ({ input, output: 1, reasoning: 0, cache: { read: 0, write: 0 } })

export function v1User(sessionID: string, id: string, created: number, body: string, extra: object[] = []): WithParts {
    return {
        info: { id, sessionID, role: "user", time: { created }, agent: "build",
            model: { providerID: identity.providerId, modelID: identity.modelId } },
        parts: [{ id: `prt_${id.slice(4)}_00`, type: "text", text: body }, ...extra],
    } as unknown as WithParts
}
export function v1Assistant(sessionID: string, id: string, created: number, parent: string, items: object[], input = 1000): WithParts {
    return {
        info: { id, sessionID, role: "assistant", time: { created, completed: created + 1 }, parentID: parent,
            modelID: identity.modelId, providerID: identity.providerId, mode: "build", agent: "build",
            path: { cwd: "/m3d", root: "/m3d" }, cost: 0, tokens: tokens(input), finish: "stop" },
        parts: [
            { id: `prt_${id.slice(4)}_00`, type: "step-start" },
            ...items.map((item, index) => ({ id: `prt_${id.slice(4)}_${String(index + 1).padStart(2, "0")}`, ...item })),
            { id: `prt_${id.slice(4)}_99`, type: "step-finish", reason: "stop", cost: 0, tokens: tokens(input) },
        ],
    } as unknown as WithParts
}
export const v1Tool = (callID: string, tool = "read", output = `RAW ${callID} `.repeat(40), input: object = { path: callID }) => ({
    type: "tool", callID, tool, state: { status: "completed", input, output, title: tool, metadata: {}, time: { start: 1, end: 2 } },
})
export const v1Text = (text: string) => ({ type: "text", text })

/** Nine messages: an opening request, two compressible notes around a two-output step, the
 *  instruction, then staging and execute steps. IDs and part IDs sort in creation order. */
export async function v1Session(options: {
    registry: OrdinaryCounterRegistry
    sessionID?: string
    compacted?: boolean
    /** The body output of call bodym3d01, and the input tokens of the final (accepted) reading. */
    body?: string
    lastInput?: number
    /** Add a generated (synthetic) text part to the instruction message: the host importer splits it off as a companion row. */
    companion?: boolean
    /** A second compress call in msg_m3d_07 and a second execute in msg_m3d_08: two applications
     *  whose execute calls share one assistant row (several executes in one imported row). */
    sameRow?: boolean
    /** M3e: two v1 receipts (standalone user messages with one ignored text part, as v1's
     *  sendIgnoredMessage writes them): msg_m3d_02r inside the first compress range, msg_m3d_11r last. */
    receipts?: boolean | "long"
    /** M3e: the host fork's empty ignored replay marker (content-filter-fallback.ts replayMarker at
     *  acf-main f92dc8607a) as a second part of the instruction message: a mixed message, not a receipt. */
    replayMarker?: boolean
    /** M3e review: msg_m3d_11 is an unfinished assistant (no completion, no step-finish); the
     *  accepted reading is then msg_m3d_10. */
    unfinishedLast?: boolean
}) {
    assert.equal(process.env.ICM_TEST_XDG_ISOLATED, "1")
    const sessionID = options.sessionID ?? `ses_m3d_${randomUUID().replace(/-/g, "").slice(0, 16)}`
    const state = createSessionState(options.registry)
    establishTestOrdinaryEpoch(state, identity)
    state.sessionId = sessionID
    state.agentName = "build"
    state.contextAwareness.lastTokenCount = 10_000
    state.contextAwareness.usableCapacity = 20_000
    state.modelContextLimit = state.modelInputLimit = 20_000
    const config = deepCloneConfig(defaultConfig)
    config.manageNotification = "off"
    config.contextAwareness.stepProtection = 0
    config.stepProtection.enabled = false
    config.tools.settings.protectedTools = []
    config.tools.compress.protectedTools = []
    config.protectedFilePatterns = []
    Object.assign(config, LEGACY_MANAGED_PROTECTION)
    if (options.sameRow) config.protectedCompressedBlocks = false
    config.compactionAuto = false
    const s = sessionID
    let raw: WithParts[] = [
        v1User(s, "msg_m3d_00", 1000, "earlier request"),
        v1Assistant(s, "msg_m3d_01", 2000, "msg_m3d_00", [v1Text("removable first note ".repeat(20))]),
        v1Assistant(s, "msg_m3d_02", 3000, "msg_m3d_00", [v1Tool("keepm3d01"), options.body === undefined ? v1Tool("bodym3d01") : v1Tool("bodym3d01", "read", options.body)]),
        v1Assistant(s, "msg_m3d_03", 4000, "msg_m3d_00", [v1Text("removable second note ".repeat(20))]),
        v1User(s, "msg_m3d_04", 5000, "current request",
            [...(options.companion ? [{ id: "prt_m3d_04_01", type: "text", text: "Generated context for the request.", synthetic: true }] : []),
                ...(options.replayMarker ? [{ id: "prt_m3d_04_02", type: "text", text: "", synthetic: true, ignored: true,
                    metadata: { content_filter_replay: true } }] : [])]),
        v1Assistant(s, "msg_m3d_05", 6000, "msg_m3d_04", [v1Tool("distm3d01", "extract-distill", ""), v1Tool("prunm3d01", "prune", "")]),
        v1Assistant(s, "msg_m3d_06", 7000, "msg_m3d_04", [v1Tool("exe1m3d01", "execute-management", "")]),
        v1Assistant(s, "msg_m3d_07", 8000, "msg_m3d_04", [v1Tool("compm3d01", "compress", ""),
            ...(options.sameRow ? [v1Tool("cmp3m3d01", "compress", "")] : [])]),
        v1Assistant(s, "msg_m3d_08", 9000, "msg_m3d_04", [v1Tool("exe2m3d01", "execute-management", ""),
            ...(options.sameRow ? [v1Tool("exe4m3d01", "execute-management", "")] : [])]),
        v1Assistant(s, "msg_m3d_09", 10000, "msg_m3d_04", [v1Text("removable third note ".repeat(20))]),
        v1Assistant(s, "msg_m3d_10", 11000, "msg_m3d_04", [v1Tool("cmp2m3d01", "compress", "")]),
        v1Assistant(s, "msg_m3d_11", 12000, "msg_m3d_04", [v1Tool("exe3m3d01", "execute-management", "")], options.lastInput ?? 10_000),
    ]
    if (options.receipts) {
        // "long" repeats each report's tail so a test can tell whether note text is ever counted.
        const pad = options.receipts === "long" ? "\n" + "  detail line of the receipt report\n".repeat(200) : ""
        const receipt = (id: string, created: number, text: string) => {
            const message = v1User(s, id, created, text + pad)
            Object.assign(message.parts[0] as object, { ignored: true })
            return message
        }
        raw.splice(3, 0, receipt("msg_m3d_02r", 3500, "▣ ICM | Pruned 1 output\n\n  read keepm3d01 ~1.2K"))
        // A leading blank line: the importer's title is the first NONBLANK line.
        raw.push(receipt("msg_m3d_11r", 12500, "\n▣ ICM | Executed management queue: 1 op\n  total ~2.4K recovered"))
    }
    if (options.compacted) {
        // A completed native compaction before this history (v1 shapes): v1's transform sees it,
        // and v1's first transform processed it (checkSession), as every later write records.
        const compaction = v1User(s, "msg_m3c_00", 100, "What did we do so far?")
        compaction.parts = [{ id: "prt_m3c_00_00", type: "compaction", auto: false } as any]
        const summary = v1Assistant(s, "msg_m3c_01", 200, "msg_m3c_00", [v1Text("EARLIER WORK SUMMARY ".repeat(10))])
        Object.assign(summary.info as any, { summary: true })
        raw = [compaction, summary, ...raw]
        state.lastCompaction = 200
    }
    if (options.unfinishedLast) {
        const last = raw.find((message) => message.info.id === "msg_m3d_11")!
        delete (last.info as any).time.completed
        delete (last.info as any).finish
        last.parts = last.parts.filter((part: any) => part.type !== "step-finish")
    }
    establishExactAcceptedReading(state, raw.find((message) => message.info.id === (options.unfinishedLast ? "msg_m3d_10" : "msg_m3d_11"))!, identity)
    const logger: any = { debug() {}, info() {}, warn() {}, error() {}, forSession() { return logger } }
    const client: any = { session: { messages: async () => ({ data: raw }), prompt: async () => {} }, tui: { showToast: async () => {} } }
    const context: KernelToolContext = {
        client, config, logger, workingDirectory: "", getState: () => state,
        commitPolicyGraph: async ({ sessionID: id, projected }: { sessionID: string; projected: SessionState }) => {
            if (!(await writeV7Sidecar(id, snapshotPersistedSessionState(projected), logger, raw)))
                throw new Error("v1 session fixture: the projected state did not serialize")
        },
    }
    const call = (messageID: string, callID: string): any => ({
        sessionID, messageID, callID, agent: "build", directory: "", worktree: "",
        abort: new AbortController().signal, metadata() {}, ask: async () => {},
    })
    const ref = (id: string) => state.messageRefs.byRawId.get(id) ?? assert.fail(`no ref for ${id}`)
    const outputRef = (callID: string) => {
        const parent = raw.find((m) => m.parts.some((p: any) => p.type === "tool" && p.callID === callID))!
        const result = `${ref(parent.info.id)}-${callID.slice(0, 6)}`
        state.manageableIdMap.set(result, callID)
        return result
    }
    const ready = () => {
        state.contextAwareness.managementPhaseActive = true
        assignMessageRefs(state, raw)
        state.currentStep = stepChronology(state, raw, new Set()).total
        syncToolCache(state, config, logger, raw, new Set())
    }
    const own = (messageID: string) => establishExactOwningCurrency(state, [messageID], identity)
    return {
        sessionID, state, config, logger,
        get raw() { return raw },
        set raw(value: WithParts[]) { raw = value },
        async prune(callID: string) {
            ready(); await own("msg_m3d_05")
            return createPruneTool(context).execute({ ids: [outputRef(callID)] }, call("msg_m3d_05", "prunm3d01"))
        },
        async distill(callID: string, text: string) {
            ready(); await own("msg_m3d_05")
            return createDistillTool(context).execute({ targets: [{ id: outputRef(callID), distillation: text }] },
                call("msg_m3d_05", "distm3d01"))
        },
        async compress(start = "msg_m3d_01", end = "msg_m3d_03", summary = "M3D SUMMARY") {
            ready(); await own("msg_m3d_07")
            return createCompressTool(context).execute({ topic: "m3d", content: { startId: ref(start), endId: ref(end), summary } },
                call("msg_m3d_07", "compm3d01"))
        },
        /** A second compress over block b1 and the third note: it consumes b1, so its O (which
         *  inherits b1's omissions) is strictly larger than its own D. */
        async compressOver(start: string, end = "msg_m3d_09", summary = "M3D SECOND SUMMARY\n(b1)") {
            ready(); await own("msg_m3d_10")
            return createCompressTool(context).execute({ topic: "m3d-2", content: { startId: start.startsWith("b") ? start : ref(start),
                endId: ref(end), summary } }, call("msg_m3d_10", "cmp2m3d01"))
        },
        /** `sameRow` only: the second compress call in msg_m3d_07, with the tool's full arguments. */
        async compressSecond(args: { start: string; end: string; summary: string; preserve?: string[]; replace?: string[] }) {
            ready(); await own("msg_m3d_07")
            const startId = args.start.startsWith("b") ? args.start : ref(args.start)
            return createCompressTool(context).execute({ topic: "m3d-3", content: { startId, endId: ref(args.end), summary: args.summary },
                ...(args.preserve ? { preserve: args.preserve.map((id) => id.startsWith("msg_") ? ref(id) : outputRef(id)) } : {}),
                ...(args.replace ? { replace: args.replace } : {}) } as any, call("msg_m3d_07", "cmp3m3d01"))
        },
        /** `sameRow` only: the second execute in msg_m3d_08. */
        async executeSecond() {
            await own("msg_m3d_08")
            return createExecuteTool(context).execute({}, call("msg_m3d_08", "exe4m3d01"))
        },
        /** The first compress with a preserve list (refs resolved here). */
        async compressPreserving(preserve: string[], start = "msg_m3d_01", end = "msg_m3d_03", summary = "M3D SUMMARY") {
            ready(); await own("msg_m3d_07")
            return createCompressTool(context).execute({ topic: "m3d", content: { startId: ref(start), endId: ref(end), summary },
                preserve: preserve.map((id) => id.startsWith("msg_") ? ref(id) : outputRef(id)) } as any, call("msg_m3d_07", "compm3d01"))
        },
        async execute(which: boolean | 1 | 2 | 3 = true) {
            const step = which === false ? 1 : which === true ? 2 : which
            const owner = `msg_m3d_${["06", "08", "11"][step - 1]}`
            await own(owner)
            return createExecuteTool(context).execute({}, call(owner, `exe${step}m3d01`))
        },
        rows() { return v1RowsFrom(raw) },
        sidecar() {
            const path = getSessionFilePath(sessionID)
            return { bytes: readFileSync(path), path }
        },
        session: { id: sessionID, parentID: null as string | null, agent: "build", title: "m3d synthetic" },
    }
}

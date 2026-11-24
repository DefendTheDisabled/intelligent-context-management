// Author: Partner-GPT 2026-11-01T00:00-05:00
// Edited by: Associate-GPT 2026-11-04T15:56-06:00 — load exact v1 objects and independent locked dependencies inside the owned checkout.
// A1's independent v1 handler boundary. No worktree lib module belongs on this path.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { registerHooks } from "node:module"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { isDeepStrictEqual } from "node:util"
import type { CaseSpec, InputRow } from "./icm3-a1-spec"
import { forkInput, forkMessageID, v2Form } from "./icm3-a1-v2"
import { A1_ROOT, ownedGitSource } from "./icm3-a1-host"

export const V1_PIN = "8881b757daf91247a065de2bf4f61535c7893c4b"
export const V1_ROOT = join(A1_ROOT, ".c0/a1-native/source")
const SOURCE = process.env.ICM_V1_ORACLE_GIT_ROOT ?? A1_ROOT
const sha = (input: Buffer | string) => createHash("sha256").update(input).digest("hex")
const logger: any = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    forSession() {
        return logger
    },
}
let loading: Promise<Record<string, any>> | undefined

/** Executable sources are exact Git blobs in the owned archive, never a loading checkout. */
export const loadNativeV1 = () => (loading ??= load())
async function load(): Promise<Record<string, any>> {
    assert.equal(process.env.ICM_TEST_XDG_ISOLATED, "1", "xdg-isolate preload required")
    const paths = [
        "lib",
        "tests/ordinary-epoch-fixture.ts",
        "package.json",
        "package-lock.json",
        "tsconfig.json",
    ]
    const materialized = ownedGitSource("a1-native", SOURCE, V1_PIN, paths)
    assert.equal(materialized.source, V1_ROOT)
    // A separate lockfile-consistent install, never a link to any loading checkout.
    if (!existsSync(join(V1_ROOT, "node_modules")))
        execFileSync(
            process.platform === "win32" ? "npm.cmd" : "npm",
            ["ci", "--ignore-scripts", "--legacy-peer-deps"],
            {
                cwd: V1_ROOT,
                stdio: "inherit",
                timeout: 120000,
                shell: process.platform === "win32",
            },
        )
    assert.ok(
        existsSync(join(V1_ROOT, "node_modules")),
        "the owned v1 archive needs its independent npm ci install",
    )

    const promptURL = pathToFileURL(join(V1_ROOT, "lib/prompts/index.ts")).href
    const hook = registerHooks({
        load(url, context, next) {
            return url === promptURL
                ? {
                      format: "module",
                      source: 'export const loadPrompt = () => ""',
                      shortCircuit: true,
                  }
                : next(url, context)
        },
    })
    try {
        const modules = await Promise.all(
            [
                "lib/state/state.ts",
                "lib/config.ts",
                "lib/message-ids.ts",
                "lib/messages/utils.ts",
                "lib/messages/apply-management.ts",
                "lib/messages/inject.ts",
                "lib/state/tool-cache.ts",
                "lib/messages/async-task-return.ts",
                "lib/messages/target-classification.ts",
                "lib/state/utils.ts",
                "lib/messages/sync.ts",
                "lib/tools/prune.ts",
                "lib/tools/distill.ts",
                "lib/tools/compress.ts",
                "lib/tools/execute.ts",
                "lib/state/persistence.ts",
                "lib/commands/promote.ts",
                "lib/commands/sweep.ts",
                "lib/fork.ts",
                "tests/ordinary-epoch-fixture.ts",
            ].map((name) => import(pathToFileURL(join(V1_ROOT, name)).href)),
        )
        const result = Object.assign({}, ...modules)
        // Real lifecycle handling writes only synthetic fixture state under the preload's
        // process-owned XDG root. It never writes the archive or any live session sidecar.
        result.__setPhysicalWriteForTests(null)
        return result
    } finally {
        hook.deregister()
    }
}

/** Only initial session/currency/admission fixture state; management authority is made by handlers. */
export async function nativeV1Harness(raw: any[], protectedTools: string[] = []) {
    const v1 = await loadNativeV1()
    let state = v1.createSessionState()
    let sessionID = raw[0].info.sessionID
    Object.assign(state, {
        sessionId: sessionID,
        agentName: "build",
        modelContextLimit: 20_000,
        modelInputLimit: 20_000,
    })
    await v1.checkSession(state, logger, raw)
    Object.assign(state.contextAwareness, {
        activated: true,
        managementPhaseActive: true,
        lastTokenCount: 10_000,
        usableCapacity: 20_000,
    })
    const identity = { providerId: "test", modelId: "model", apiModelId: "test-api" }
    const assistants = raw.filter((message) => message.info.role === "assistant")
    await v1.establishExactOwningCurrency(
        state,
        assistants.map((message) => message.info.id),
        identity,
    )
    v1.establishExactAcceptedReading(state, assistants.at(-1), identity)
    const config = structuredClone(v1.defaultConfig)
    config.manageNotification = "off"
    config.contextAwareness.stepProtection = 0
    config.stepProtection.enabled = false
    config.tools.settings.appliedCallPlaceholders = false
    config.tools.settings.protectedTools = protectedTools
    const client: any = {
        session: {
            messages: async () => ({ data: structuredClone(raw) }),
            prompt: async () => {},
            get: async () => ({ data: { id: sessionID } }),
        },
        tui: { showToast: async () => {} },
    }
    const context = { client, config, logger, workingDirectory: "", getState: () => state }
    const refresh = () => {
        v1.assignMessageRefs(state, raw)
        const compression = v1.deriveCurrentCompressionSnapshot(state, raw)
        v1.syncToolCache(state, config, logger, raw, compression.view.omittedMessageIds)
        v1.buildToolIdList(state, raw, logger, compression.view.omittedMessageIds)
        const regions = v1.buildAsyncRegionContext(state, raw, undefined, compression)
        const chronology = v1.stepChronology(state, raw, compression.view.omittedMessageIds)
        v1.insertManagementContext(state, config, logger, structuredClone(raw), {
            context: regions,
            deliverySteps: chronology.stepAtMessage,
        })
    }
    refresh()
    return {
        get state() {
            return state
        },
        raw,
        config,
        v1,
        logger,
        async replaceRaw(next: any[]) {
            raw.splice(0, raw.length, ...next)
            const owners = raw.filter((message) => message.info.role === "assistant")
            await v1.establishExactOwningCurrency(
                state,
                owners.map((message) => message.info.id),
                identity,
            )
            const reading = v1.selectProviderReading(raw)?.message
            if (reading) v1.establishExactAcceptedReading(state, reading, identity)
            refresh()
        },
        async tool(
            name: "prune" | "extract-distill" | "compress",
            args: any,
            messageID: string,
            callID: string,
        ) {
            state.contextAwareness.managementPhaseActive = true
            refresh()
            const factory =
                name === "prune"
                    ? v1.createPruneTool
                    : name === "compress"
                      ? v1.createCompressTool
                      : v1.createDistillTool
            return factory(context).execute(args, { sessionID, messageID, callID })
        },
        async execute(messageID: string, callID: string) {
            return v1.createExecuteTool(context).execute({}, { sessionID, messageID, callID })
        },
        async promote(args: string[]) {
            refresh()
            return v1.handlePromote({
                client,
                state,
                config,
                logger,
                sessionId: sessionID,
                messages: raw,
                args,
            })
        },
        async sweep(args: string[] = []) {
            refresh()
            return v1.handleSweepCommand({
                client,
                state,
                config,
                logger,
                sessionId: sessionID,
                messages: raw,
                args,
                workingDirectory: "",
            })
        },
        async restart() {
            assert.equal(await v1.saveSessionState(state, logger, raw), true)
            const restored = v1.createSessionState()
            await v1.ensureSessionInitialized(restored, sessionID, logger, raw)
            assert.equal(restored.persistedStateUnreadable, null)
            state = restored
        },
        revertFrom(seq: number) {
            for (let index = raw.length - 1; index >= 0; index--)
                if (raw[index].info.time.created >= seq) raw.splice(index, 1)
            // The host has confirmed this full stored prefix. Production uses this exact
            // numbering reconciler; rendering itself certifies surviving management commits.
            v1.rebuildNumberingIfDeleted(state, raw)
        },
        async forkProbe() {
            const targetSessionID = `${sessionID}_fork`
            const messageIDMap = Object.fromEntries(
                raw.map((message) => [message.info.id, `${message.info.id}_fork`]),
            )
            const partIDMap = Object.fromEntries(
                raw.flatMap((message) =>
                    message.parts.map((part: any) => [part.id, `${part.id}_fork`]),
                ),
            )
            const target = structuredClone(raw).map((message) => ({
                info: {
                    ...message.info,
                    id: messageIDMap[message.info.id],
                    sessionID: targetSessionID,
                    ...(message.info.parentID === undefined
                        ? {}
                        : {
                              parentID:
                                  messageIDMap[message.info.parentID] ?? message.info.parentID,
                          }),
                },
                parts: message.parts.map((part: any) => ({
                    ...part,
                    id: partIDMap[part.id],
                    messageID: messageIDMap[message.info.id],
                    sessionID: targetSessionID,
                })),
            }))
            const forkClient = {
                ...client,
                session: {
                    ...client.session,
                    messages: async ({ path }: any) => ({
                        data: path.id === sessionID ? raw : target,
                    }),
                },
            }
            await v1.createSessionForkedHandler(
                forkClient,
                new Map([[sessionID, state]]),
                logger,
            )({
                sourceSessionID: sessionID,
                targetSessionID,
                messageIDMap,
                partIDMap,
                copiedCallIDs: raw.flatMap((message) =>
                    message.parts
                        .filter((part: any) => part.type === "tool")
                        .map((part: any) => part.callID),
                ),
            })
            const restored = v1.createSessionState()
            await v1.ensureSessionInitialized(restored, targetSessionID, logger, target)
            assert.equal(restored.persistedStateUnreadable, null)
            const rendered = structuredClone(target)
            v1.applyManagement(restored, logger, config, rendered)
            return { restored, rendered }
        },
        async forkInto(
            targetSessionID: string,
            target: any[],
            messageIDMap: Record<string, string>,
            partIDMap: Record<string, string>,
        ) {
            const sourceSessionID = sessionID
            const forkClient = {
                ...client,
                session: {
                    ...client.session,
                    messages: async ({ path }: any) => ({
                        data: path.id === sourceSessionID ? raw : target,
                    }),
                },
            }
            await v1.createSessionForkedHandler(
                forkClient,
                new Map([[sourceSessionID, state]]),
                logger,
            )({
                sourceSessionID,
                targetSessionID,
                messageIDMap,
                partIDMap,
                copiedCallIDs: raw.flatMap((message) =>
                    message.parts
                        .filter((part: any) => part.type === "tool")
                        .map((part: any) => part.callID),
                ),
            })
            const restored = v1.createSessionState()
            await v1.ensureSessionInitialized(restored, targetSessionID, logger, target)
            assert.equal(restored.persistedStateUnreadable, null)
            state = restored
            sessionID = targetSessionID
            raw.splice(0, raw.length, ...target)
            refresh()
        },
        render() {
            v1.assignMessageRefs(state, raw)
            const messages = structuredClone(raw)
            v1.applyManagement(state, logger, config, messages)
            v1.insertMessageIdContext(state, config, logger, messages)
            return messages
        },
    }
}

/**
 * Host correspondence, not ICM's evidence mapper. v1: 9d75c7495e session/v1 schema
 * and message-v2; v2: 56e72bb8c8 session-message schema. The input is authored content.
 * Each real v1 part carries its own prt_ identity; the inverse uses this explicit table.
 */
export function nativeForm(rows: readonly InputRow[], name: string, sessionOverride?: string) {
    const sessionID = sessionOverride ?? `ses_a1_v1_${name}`
    const messages: any[] = []
    const partSources = new Map<
        string,
        { rowID: string; index?: number; skill?: number; ownText?: boolean }
    >()
    const firstUser =
        rows.find((row) => row.message.type === "user")?.message.id ?? "msg_a1_no_user"
    const part = (
        rowID: string,
        suffix: string,
        value: any,
        origin?: { index?: number; skill?: number; ownText?: boolean },
    ) => {
        const id = `prt_${rowID}_${suffix}`
        if (origin) partSources.set(id, { rowID, ...origin })
        return { id, sessionID, messageID: rowID, ...value }
    }
    const userInfo = (row: InputRow, id = row.message.id) => ({
        id,
        sessionID,
        role: "user",
        agent: "build",
        model: { providerID: "test", modelID: "model" },
        time: { created: row.seq },
    })
    const assistantInfo = (row: InputRow) => ({
        id: row.message.id,
        sessionID,
        role: "assistant",
        parentID: firstUser,
        agent: "build",
        mode: "build",
        modelID: row.message.model?.id ?? "model",
        providerID: row.message.model?.providerID ?? "test",
        path: { cwd: "", root: "" },
        cost: 0,
        time: {
            created: row.seq,
            ...(row.message.time.completed === undefined ? {} : { completed: row.seq + 1 }),
        },
        ...(row.message.finish === undefined ? { finish: "stop" } : { finish: row.message.finish }),
        tokens: row.message.tokens ?? {
            input: 0,
            output: 0,
            reasoning: 0,
            cache: { read: 0, write: 0 },
        },
    })
    const callbacks = new Map<
        string,
        { child: string; head: string; tail: string; nativeHead: string; nativeTail: string }
    >()
    for (const row of rows)
        if (row.message.type === "synthetic" && row.message.metadata?.source === "subagent") {
            const m = row.message,
                child = m.metadata.childID
            assert.equal(
                m.metadata.state,
                "completed",
                "only the completed native callback binding is declared here",
            )
            const nativeHead = `<subagent sessionID="${child}" state="completed" description="${m.description}">\n`
            const nativeTail = "\n</subagent>"
            assert.ok(
                m.text.startsWith(nativeHead) && m.text.endsWith(nativeTail),
                "v2 callback must equal its pinned producer wrapper",
            )
            callbacks.set(m.id, {
                child,
                head: `<task id="${child}" state="completed">\n<task_result>\n`,
                tail: "\n</task_result>\n</task>",
                nativeHead,
                nativeTail,
            })
        }
    for (const row of [...rows].sort((a, b) => a.seq - b.seq)) {
        const m = row.message
        if (m.type === "user" || m.type === "synthetic" || m.type === "skill") {
            const parts = (m.skills ?? []).map((skill: any, index: number) =>
                part(
                    m.id,
                    `skill${index}`,
                    { type: "text", text: skill.text ?? "", synthetic: true },
                    { skill: index },
                ),
            )
            const callback = callbacks.get(m.id)
            const text = callback
                ? callback.head +
                  m.text.slice(callback.nativeHead.length, -callback.nativeTail.length) +
                  callback.tail
                : m.text
            parts.push(
                part(
                    m.id,
                    "text",
                    { type: "text", text, ...(m.type === "user" ? {} : { synthetic: true }) },
                    { ownText: true },
                ),
            )
            messages.push({ info: userInfo(row), parts })
        } else if (m.type === "assistant") {
            const info = assistantInfo(row)
            const parts = [part(m.id, "start", { type: "step-start" })]
            for (const [index, item] of m.content.entries()) {
                if (item.type === "text" || item.type === "reasoning") {
                    parts.push(
                        part(
                            m.id,
                            `item${index}`,
                            {
                                type: item.type,
                                text: item.text,
                                ...(item.native === undefined ? {} : { metadata: item.native }),
                            },
                            { index },
                        ),
                    )
                    continue
                }
                assert.equal(item.type, "tool", `unsupported v1 assistant content ${item.type}`)
                const state: any = {
                    status: item.state.status === "streaming" ? "pending" : item.state.status,
                    input: item.state.input,
                    title: item.name,
                    metadata: item.state.metadata ?? {},
                    time: {
                        start: row.seq,
                        ...(item.time.completed === undefined ? {} : { end: row.seq + 1 }),
                    },
                }
                if (state.status === "completed") {
                    state.output = item.state.content
                        .filter((p: any) => p.type === "text")
                        .map((p: any) => p.text)
                        .join("\n\n")
                    state.attachments = item.state.content
                        .filter((p: any) => p.type === "file")
                        .map((file: any, n: number) =>
                            part(m.id, `attachment${index}_${n}`, {
                                type: "file",
                                mime: file.mime,
                                filename: file.name,
                                url: file.uri,
                            }),
                        )
                } else if (state.status === "error")
                    state.error = item.state.error.message ?? JSON.stringify(item.state.error)
                const child = item.name === "subagent" ? item.state.metadata?.sessionID : undefined
                const callback =
                    child && [...callbacks.values()].find((value) => value.child === child)
                if (callback) {
                    // 9d75c7495e tool/task.ts backgroundResult -> renderOutput,
                    // including ASYNC_STARTED and the running task_status body.
                    state.output = `<task id="${child}" state="running">\n<summary>Async task started</summary>\n<task_status>\nThe task is running asynchronously. Follow the Async Task Protocol.\n</task_status>\n</task>`
                    state.metadata = {
                        sessionId: child,
                        jobId: child,
                        parentSessionId: sessionID,
                        background: true,
                    }
                }
                parts.push(
                    part(
                        m.id,
                        `item${index}`,
                        {
                            type: "tool",
                            callID: item.id,
                            tool: callback ? "task" : item.name,
                            state,
                            ...(item.executed ? { metadata: { providerExecuted: true } } : {}),
                        },
                        { index },
                    ),
                )
            }
            if (m.time.completed !== undefined)
                parts.push(
                    part(m.id, "finish", {
                        type: "step-finish",
                        reason: "stop",
                        cost: 0,
                        tokens: info.tokens,
                    }),
                )
            messages.push({ info, parts })
        } else if (m.type === "compaction" && m.status === "completed" && !m.native?.messages) {
            const marker = `${m.id}_marker`
            messages.push({
                info: userInfo(row, marker),
                parts: [part(marker, "compaction", { type: "compaction", auto: false })],
            })
            const info = {
                ...assistantInfo(row),
                parentID: marker,
                agent: "compaction",
                mode: "compaction",
                summary: true,
                finish: "stop",
                time: { created: row.seq + 0.1, completed: row.seq + 0.2 },
            }
            messages.push({
                info,
                parts: [
                    part(m.id, "start", { type: "step-start" }),
                    part(m.id, "summary", { type: "text", text: m.summary }, { ownText: true }),
                    part(m.id, "finish", {
                        type: "step-finish",
                        reason: "stop",
                        cost: 0,
                        tokens: info.tokens,
                    }),
                ],
            })
        } else
            throw new Error(
                `${name}: ${m.type} has no admitted native-v1 form; classify its contract explicitly`,
            )
    }
    return { sessionID, messages, partSources, callbacks }
}

export function summarizePresented(message: any) {
    return {
        id: message.id,
        text:
            message.type === "assistant"
                ? message.content
                      .filter((item: any) => item.type !== "tool")
                      .map((item: any) => item.text)
                      .join("")
                : "text" in message
                  ? message.text
                  : message.type === "shell"
                    ? message.output?.output
                    : undefined,
        ...(message.type === "user" && message.skills !== undefined
            ? { skills: message.skills }
            : {}),
        ...(message.type === "compaction" && message.status === "completed"
            ? { summary: message.summary, native: message.native }
            : {}),
        ...(message.type === "assistant"
            ? {
                  proof: message.content
                      .filter((item: any) => item.type === "text")
                      .map((item: any) => item.native ?? null),
                  tools: message.content.flatMap((item: any) =>
                      item.type === "tool"
                          ? [
                                {
                                    id: item.id,
                                    input: item.state.input,
                                    status: item.state.status,
                                    content: item.state.content,
                                    error: item.state.error,
                                },
                            ]
                          : [],
                  ),
              }
            : {}),
    }
}

/** Invert only the declared content bindings over v1's actual rendered result. */
export function projectNative(
    spec: CaseSpec,
    form: ReturnType<typeof nativeForm>,
    harness: Awaited<ReturnType<typeof nativeV1Harness>>,
    coreRows: readonly InputRow[] = spec.rows,
) {
    const { v1, state, config } = harness
    const messages = structuredClone(harness.raw)
    v1.stripHallucinations(
        messages.map((message: any) => ({
            ...message,
            parts: message.parts.filter(
                (part: any) => part.type !== "tool" || part.metadata?.providerExecuted !== true,
            ),
        })),
    )
    v1.applyManagement(state, logger, config, messages)
    const unlabelled = structuredClone(messages)
    const raw = new Map(coreRows.map((row) => [row.message.id, row]))
    // Stable Core ordinals are a declared host binding, not a policy-state input.
    const byRawId = new Map<string, string>(),
        byRef = new Map<string, string>()
    let ordinal = 0
    for (const row of [...coreRows].sort((a, b) => a.seq - b.seq)) {
        if (
            ![
                "user",
                "synthetic",
                "skill",
                "shell",
                "location-switched",
                "assistant",
                "compaction",
            ].includes(row.message.type)
        )
            continue
        const ref = `msg${String(ordinal).padStart(4, "0")}`
        byRawId.set(row.message.id, ref)
        byRef.set(ref, row.message.id)
        ordinal++
    }
    const tagState = { ...state, messageRefs: { byRawId, byRef, nextRef: spec.rows.length } }
    const tagView = messages.map((message: any) => ({
        ...message,
        parts: message.parts.filter(
            (part: any) => part.type !== "tool" || part.metadata?.providerExecuted !== true,
        ),
    }))
    if (spec.emit !== false) v1.insertMessageIdContext(tagState, config, logger, tagView)
    const rows: InputRow[] = [],
        labels: any[] = []
    const summaries = new Map(
        unlabelled
            .filter((message: any) => message.info.summary === true)
            .map((message: any) => [message.info.id, message]),
    )
    for (const message of unlabelled) {
        const source = raw.get(message.info.id)
        if (!source) {
            const checkpoint = spec.rows.find(
                (row) =>
                    row.message.type === "compaction" &&
                    message.info.id === `${row.message.id}_marker`,
            )
            if (checkpoint) {
                const summary: any = summaries.get(checkpoint.message.id)
                const out = structuredClone(checkpoint.message)
                out.summary = summary
                    ? summary.parts
                          .filter((part: any) => part.type === "text")
                          .map((part: any) => part.text)
                          .join("")
                    : ""
                rows.push({ seq: checkpoint.seq, message: out })
                // One Core address belongs to As. Its actual v1 tag supplies the label;
                // when As was omitted, the immutable host wrapper keeps that same address.
                let tagged = tagView.find((part: any) => part.info.id === checkpoint.message.id)
                const before = summary?.parts ?? []
                if (!tagged && spec.emit !== false) {
                    // As was genuinely omitted by the real handler. Core's persistent,
                    // one-address wrapper is the declared host binding, not resurrected
                    // summary content. Obtain its suffix from the real tagger on an empty
                    // copy of that native identity, never from a reader or a template guess.
                    const identity = harness.raw.find(
                        (part: any) => part.info.id === checkpoint.message.id,
                    )
                    assert.ok(identity)
                    tagged = { info: structuredClone(identity.info), parts: [] }
                    v1.insertMessageIdContext(tagState, config, logger, [tagged])
                }
                const added =
                    tagged?.parts.filter(
                        (part: any) =>
                            part.type === "text" && !before.some((old: any) => old.id === part.id),
                    ) ?? []
                if (added.length)
                    labels.push({
                        messageID: checkpoint.message.id,
                        kind: "trailing",
                        text: added.map((part: any) => part.text).join(""),
                    })
                continue
            }
            assert.ok(
                message.info.id.startsWith("msg_icm_summary_"),
                `unknown rendered v1 message ${message.info.id}`,
            )
            const text = message.parts
                .filter((part: any) => part.type === "text")
                .map((part: any) => part.text)
                .join("")
            const block = Number(text.match(/<icm-id>b(\d+)<\/icm-id>/)?.[1])
            assert.ok(Number.isInteger(block), "real v1 carrier must identify its block")
            const record = state.outputAuthority.records.find(
                (item: any) => item.createdBlockId === block,
            )
            const anchor =
                raw.get(record.anchorMessageId) ??
                spec.rows.find(
                    (row) =>
                        row.message.type === "compaction" &&
                        `${row.message.id}_marker` === record.anchorMessageId,
                )
            assert.ok(anchor, "the real v1 anchor must have a declared Core row correspondent")
            rows.push({
                seq: anchor.seq,
                message: { id: `ctx_a1_${spec.name}_b${block}`, type: "synthetic", text },
            })
            continue
        }
        if (source.message.type === "compaction") continue // its marker emitted the single Core wrapper above
        const out = structuredClone(source.message)
        if (out.type === "assistant")
            out.content = message.parts.flatMap((part: any) => {
                const origin = form.partSources.get(part.id)
                if (!origin || origin.index === undefined) return []
                const original = source.message.content[origin.index]
                if (part.type === "text" || part.type === "reasoning")
                    return [
                        {
                            ...original,
                            type: part.type,
                            text: part.text,
                            ...(original.text === part.text ? {} : { native: undefined }),
                        },
                    ]
                if (part.type !== "tool") return []
                const value = structuredClone(original)
                const nativeInput = form.messages
                    .find((row: any) => row.info.id === message.info.id)
                    ?.parts.find((source: any) => source.id === part.id)?.state?.input
                // Address vocabulary is part of the two native input forms. Restore the
                // already-authored Core counterpart only when real v1 left this input
                // unchanged; an actual scrub/representation edit must survive inversion.
                value.state.input = isDeepStrictEqual(part.state.input, nativeInput)
                    ? structuredClone(original.state.input)
                    : part.state.input
                if (part.state.status === "error")
                    value.state.error = { ...original.state.error, message: part.state.error }
                if (part.state.status === "completed" && original.name !== "subagent") {
                    const old = original.state.content
                        .filter((item: any) => item.type === "text")
                        .map((item: any) => item.text)
                        .join("\n\n")
                    if (old !== part.state.output) {
                        const first = original.state.content.findIndex(
                            (item: any) => item.type === "text",
                        )
                        value.state.content = original.state.content.flatMap(
                            (item: any, index: number) =>
                                item.type === "file"
                                    ? [item]
                                    : index === first
                                      ? [{ type: "text", text: part.state.output }]
                                      : [],
                        )
                        if (first < 0)
                            value.state.content.unshift({ type: "text", text: part.state.output })
                    }
                }
                return [value]
            })
        else if (out.type === "compaction")
            out.summary = message.parts
                .filter((part: any) => part.type === "text")
                .map((part: any) => part.text)
                .join("")
        else
            for (const part of message.parts) {
                const origin = form.partSources.get(part.id)
                if (part.type !== "text" || !origin) continue
                if (origin.ownText) {
                    const callback = form.callbacks.get(out.id)
                    out.text = callback
                        ? callback.nativeHead +
                          part.text.slice(callback.head.length, -callback.tail.length) +
                          callback.nativeTail
                        : part.text
                } else if (origin.skill !== undefined) out.skills[origin.skill].text = part.text
            }
        rows.push({ seq: source.seq, message: out })
        const tagged = tagView.find((item: any) => item.info.id === message.info.id)
        const changed = tagged?.parts.find(
            (part: any) =>
                part.type === "tool" &&
                part.state.status === "completed" &&
                part.state.output !==
                    message.parts.find((before: any) => before.id === part.id)?.state?.output,
        )
        if (changed) {
            const before = message.parts.find((part: any) => part.id === changed.id).state.output
            const content = out.content.find(
                (part: any) => part.type === "tool" && part.id === changed.callID,
            ).state.content
            labels.push({
                messageID: out.id,
                kind: "tool",
                callID: changed.callID,
                format: content.length === 1 && content[0].type === "text" ? "text" : "content",
                text: changed.state.output.slice(before.length),
            })
        } else {
            const added =
                tagged?.parts.filter(
                    (part: any) =>
                        part.type === "text" &&
                        !message.parts.some((before: any) => before.id === part.id),
                ) ?? []
            if (added.length)
                labels.push({
                    messageID: out.id,
                    kind: "trailing",
                    text: added.map((part: any) => part.text).join(""),
                })
            else if (out.type === "assistant" && spec.emit !== false) {
                // Declared host binding (CP-ocp-097 17.44, C0 e025): a terminal errored LOCAL tool carries the
                // row label in its error.message. v1 left such a row untagged, so this fires only where v1 did.
                const tools = (out.content ?? []).filter((part: any) => part.type === "tool")
                const last = tools.at(-1)
                const local = (part: any) => part.executed !== true
                const target = last && local(last)
                    ? last
                    : tools.findLast((part: any) => local(part) &&
                          (part.state.status === "completed" || part.state.status === "error"))
                if (target?.state.status === "error") {
                    const ref = byRawId.get(out.id)
                    assert.ok(ref, `A1 errored-label binding needs the row's stable ordinal: ${out.id}`)
                    labels.push({
                        messageID: out.id,
                        kind: "tool",
                        callID: target.id,
                        format: "error",
                        text: v1.formatMessageIdTag(ref),
                    })
                }
            }
        }
    }
    const nativeOrder = rows.map((row) => row.message.id)
    if (spec.wrapperBinding) {
        const checkpoint = rows.find((row) => row.message.type === "compaction")
        assert.ok(checkpoint, "the declared wrapper binding needs its checkpoint")
        const block =
            spec.wrapperBinding.kind === "R68-marker" ? 1 : spec.wrapperBinding.afterBlock!
        const carrier = rows.find((row) => row.message.id === `ctx_a1_${spec.name}_b${block}`)
        if (carrier) {
            const contentOrder = rows
                .filter((row) => row.message.id.startsWith("ctx_"))
                .map((row) => row.message.id)
            rows.splice(rows.indexOf(checkpoint), 1)
            rows.splice(
                rows.indexOf(carrier) + (spec.wrapperBinding.kind === "R68-marker" ? 0 : 1),
                0,
                checkpoint,
            )
            assert.deepEqual(
                rows
                    .filter((row) => row.message.id.startsWith("ctx_"))
                    .map((row) => row.message.id),
                contentOrder,
                "a wrapper binding must not reverse or invent managed content",
            )
        }
    }
    return { rows, labels, nativeOrder }
}

export async function expectedSpec(spec: CaseSpec, substory = false) {
    assert.ok(substory || spec.oracle === "v1-parity" || spec.wrapperBinding?.kind === "R68-marker")
    const content = structuredClone(spec.rows)
    const v2 = v2Form(spec)
    const coreContent = structuredClone(v2.initial)
    let form = nativeForm(content, spec.name)
    const harness = await nativeV1Harness(form.messages)
    const observations = new Map<string, ReturnType<typeof projectNative>>()
    const trace: any[] = []
    for (const [index, action] of spec.actions.entries()) {
        if (action.op === "stage") {
            assert.equal(
                harness.state.stagedOps.length,
                0,
                "each authored stage starts from an executed/empty queue",
            )
            let rejected = false
            try {
                await harness.tool(action.tool, action.args, action.at.messageID, action.at.callID)
            } catch (error) {
                if (!action.rejects) throw error
                rejected = true
            }
            // These handlers may return their refusal diagnostic rather than throw.
            // A valid stage must actually enqueue; never catch our own assertion.
            rejected ||= harness.state.stagedOps.length === 0
            assert.equal(
                rejected,
                action.rejects === true,
                `${spec.name}: actual v1 handler rejection differs from the authored operation`,
            )
            trace.push({
                handler: action.tool,
                at: action.at,
                rejected,
                staged: harness.state.stagedOps.length,
            })
        } else if (action.op === "execute") {
            await harness.execute(action.at.messageID, action.at.callID)
            trace.push({
                handler: "execute-management",
                at: action.at,
                pending: harness.state.stagedOps.length,
            })
        } else if (action.op === "append") {
            content.push(structuredClone(action.row))
            const counterpart = v2.actions[index]
            assert.equal(counterpart.op, "append")
            coreContent.push(
                structuredClone((counterpart as Extract<typeof counterpart, { op: "append" }>).row),
            )
            form = nativeForm(content, spec.name)
            await harness.replaceRaw(form.messages)
        } else if (action.op === "promote") {
            const result = await harness.promote(action.refs)
            assert.equal(result.success, true, result.message)
            trace.push({ handler: "promote", refs: action.refs })
        } else if (action.op === "sweep") {
            await harness.sweep(action.args)
            trace.push({ handler: "sweep", args: action.args })
        } else if (action.op === "restart") {
            await harness.restart()
            trace.push({ handler: "restart/restoreFromPersistence" })
        } else if (action.op === "revert") {
            harness.revertFrom(action.seq)
            for (let index = content.length - 1; index >= 0; index--)
                if (content[index].seq >= action.seq) content.splice(index, 1)
            for (let index = coreContent.length - 1; index >= 0; index--)
                if (coreContent[index].seq >= action.seq) coreContent.splice(index, 1)
            trace.push({ handler: "confirmed-undo/rebuildNumberingIfDeleted", from: action.seq })
        } else if (action.op === "fork") {
            const input = forkInput(spec.name, action.target, coreContent)
            const selected = (row: InputRow) =>
                row.seq <= input.through &&
                (row.message.type === "assistant"
                    ? row.message.time.completed !== undefined
                    : !["shell", "compaction"].includes(row.message.type) ||
                      row.message.status !== "running")
            const ids = new Map(
                coreContent.map((row) => [row.message.id, forkMessageID(input.eventID, row.seq)]),
            )
            const copy = (rows: InputRow[]) =>
                rows.filter(selected).map((row) => ({
                    seq: row.seq,
                    message: {
                        ...structuredClone(row.message),
                        id: ids.get(row.message.id),
                        ...(typeof row.message.metadata?.keepID === "string" &&
                        ids.has(row.message.metadata.keepID)
                            ? {
                                  metadata: {
                                      ...row.message.metadata,
                                      keepID: ids.get(row.message.metadata.keepID),
                                  },
                              }
                            : {}),
                    },
                }))
            const targetContent = copy(content),
                targetCore = copy(coreContent)
            const targetForm = nativeForm(targetContent, spec.name, action.target)
            const messageIDs: Record<string, string> = {},
                partIDs: Record<string, string> = {}
            for (const message of form.messages) {
                const id =
                    ids.get(message.info.id) ??
                    [...ids].find(([source]) => `${source}_marker` === message.info.id)?.[1] +
                        "_marker"
                const target = targetForm.messages.find((row: any) => row.info.id === id)
                assert.ok(target, "native fork counterpart must name every selected source message")
                messageIDs[message.info.id] = target.info.id
                assert.equal(message.parts.length, target.parts.length)
                message.parts.forEach((part: any, position: number) => {
                    partIDs[part.id] = target.parts[position].id
                })
            }
            await harness.forkInto(action.target, targetForm.messages, messageIDs, partIDs)
            content.splice(0, content.length, ...targetContent)
            coreContent.splice(0, coreContent.length, ...targetCore)
            form = targetForm
            trace.push({
                handler: "createSessionForkedHandler/restoreFromPersistence",
                sourceRows: Object.keys(messageIDs).length,
            })
        } else if (action.op === "observe")
            observations.set(
                action.key,
                projectNative({ ...spec, rows: content }, form, harness, coreContent),
            )
        else throw new Error(`independent pipeline probe does not yet admit ${action.op}`)
    }
    return { observations, trace }
}

/** A Core-only lifecycle/kept contract may still contain executable native management.
 * Execute that bounded prefix as evidence, but never use it to label the whole Core
 * population contract v1-parity or to select its expected state. */
export async function executeNativeSubstory(spec: CaseSpec) {
    assert.equal(spec.oracle, "contract-only")
    if (!spec.actions.some((action) => action.op === "stage" || action.op === "sweep")) return null
    const supported = (row: InputRow) =>
        ["user", "synthetic", "skill", "assistant"].includes(row.message.type)
    if (!spec.rows.every(supported)) return null
    const actions: CaseSpec["actions"] = []
    for (const action of spec.actions) {
        if (action.op === "core" || (action.op === "append" && !supported(action.row))) break
        if (action.op !== "observe") actions.push(action)
    }
    if (!actions.some((action) => action.op === "stage" || action.op === "sweep")) return null
    actions.push({ op: "observe", key: "native-substory-only" })
    return expectedSpec({ ...spec, actions }, true)
}

function probeMessages(tool: string, args: any): any[] {
    const sessionID = `ses_a1_native_${tool.replaceAll("-", "")}`
    const part = (messageID: string, suffix: string, value: any) => ({
        id: `prt_${messageID}_${suffix}`,
        sessionID,
        messageID,
        ...value,
    })
    const user = "msg_a1_probe_goal"
    const assistant = (
        id: string,
        seq: number,
        callID: string,
        name: string,
        input: any,
        output: string,
    ) => ({
        info: {
            id,
            sessionID,
            role: "assistant",
            parentID: user,
            agent: "build",
            mode: "build",
            providerID: "test",
            modelID: "model",
            path: { cwd: "", root: "" },
            cost: 0,
            time: { created: seq, completed: seq + 1 },
            finish: "stop",
            tokens: { input: 9_999, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        parts: [
            part(id, "start", { type: "step-start" }),
            part(id, callID, {
                type: "tool",
                tool: name,
                callID,
                state: {
                    status: "completed",
                    input,
                    output,
                    title: name,
                    metadata: {},
                    time: { start: seq, end: seq + 1 },
                },
            }),
            part(id, "finish", {
                type: "step-finish",
                reason: "stop",
                cost: 0,
                tokens: { input: 9_999, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
            }),
        ],
    })
    return [
        {
            info: {
                id: user,
                sessionID,
                role: "user",
                agent: "build",
                model: { providerID: "test", modelID: "model" },
                time: { created: 1 },
            },
            parts: [part(user, "text", { type: "text", text: "Goal" })],
        },
        assistant(
            "msg_a1_probe_body",
            2,
            "call_body",
            "read",
            { filePath: "fixture.txt" },
            "Raw body. ".repeat(40),
        ),
        assistant("msg_a1_probe_stage", 5, "call_stage", tool, args, "staged"),
        assistant("msg_a1_probe_exec", 8, "call_exec", "execute-management", {}, "applied"),
    ]
}

export async function probeNativeHandlers() {
    const results: any[] = []
    for (const [name, args] of [
        ["prune", { ids: ["msg0001-body"] }],
        ["extract-distill", { targets: [{ id: "msg0001-body", distillation: "Oracle product" }] }],
        [
            "compress",
            {
                topic: "probe",
                content: { startId: "msg0001", endId: "msg0001", summary: "Oracle summary" },
            },
        ],
    ] as const) {
        const h = await nativeV1Harness(probeMessages(name, args))
        assert.deepEqual(
            h.state.outputAuthority.records,
            [],
            "the initial fixture authored no journal",
        )
        await h.tool(name, args, "msg_a1_probe_stage", "call_stage")
        assert.ok(h.state.stagedOps.length > 0, `${name} handler staged its operation`)
        await h.execute("msg_a1_probe_exec", "call_exec")
        assert.equal(h.state.stagedOps.length, 0)
        const rendered = h.render()
        const body = rendered.find((m: any) => m.info.id === "msg_a1_probe_body")
        if (name === "compress") assert.equal(body, undefined)
        else {
            const text = body.parts.find((p: any) => p.type === "tool").state.output
            assert.ok(
                name === "prune"
                    ? text.includes("removed")
                    : text.includes("Distilled:\nOracle product"),
            )
        }
        results.push({
            handler: name,
            journal: h.state.outputAuthority.records.length,
            rendered: rendered.map((m: any) => m.info.id),
        })
    }
    const promoted = await nativeV1Harness(probeMessages("prune", { ids: ["msg0001-body"] }), [
        "read",
    ])
    assert.equal(promoted.state.manageableIdMap.has("msg0001-body"), false)
    const grant = await promoted.promote(["msg0001"])
    assert.equal(grant.success, true, JSON.stringify(grant))
    await promoted.tool("prune", { ids: ["msg0001-body"] }, "msg_a1_probe_stage", "call_stage")
    await promoted.execute("msg_a1_probe_exec", "call_exec")
    results.push({ handler: "promote", success: grant.success })
    const swept = await nativeV1Harness(
        probeMessages("prune", { ids: ["msg0001-body"] }).slice(0, 2),
    )
    await swept.sweep()
    assert.ok(
        swept
            .render()
            .find((m: any) => m.info.id === "msg_a1_probe_body")
            .parts.find((p: any) => p.type === "tool")
            .state.output.includes("removed"),
    )
    results.push({ handler: "sweep", journal: swept.state.outputAuthority.records.length })
    const lifecycle = await nativeV1Harness(
        probeMessages("compress", {
            topic: "source",
            content: { startId: "msg0001", endId: "msg0001", summary: "Lifecycle product" },
        }),
    )
    await lifecycle.tool(
        "compress",
        {
            topic: "source",
            content: { startId: "msg0001", endId: "msg0001", summary: "Lifecycle product" },
        },
        "msg_a1_probe_stage",
        "call_stage",
    )
    await lifecycle.execute("msg_a1_probe_exec", "call_exec")
    const modelBytes = (messages: any[]) =>
        messages.map((message) => ({
            id: message.info.id,
            parts: message.parts.map((part: any) => ({
                type: part.type,
                text: part.text,
                callID: part.callID,
                input: part.state?.input,
                output: part.state?.output,
                error: part.state?.error,
            })),
        }))
    const beforeRestart = modelBytes(lifecycle.render())
    await lifecycle.restart()
    assert.deepEqual(
        modelBytes(lifecycle.render()),
        beforeRestart,
        "real v1 restart preserves model-content bytes (not synthetic creation timestamps)",
    )
    const forked = await lifecycle.forkProbe()
    assert.ok(
        forked.rendered.some((message: any) => message.info.id.startsWith("msg_icm_summary_")),
        "real v1 fork carries the compressed product",
    )
    lifecycle.revertFrom(8)
    assert.ok(
        lifecycle.render().some((message: any) => message.info.id === "msg_a1_probe_body"),
        "real v1 render restores the source after its execute row is removed",
    )
    results.push({
        handler: "restart/fork/confirmed-undo",
        carried: forked.restored.outputAuthority.records.length,
    })
    return results
}

if (process.argv.includes("--native-handler-probe"))
    console.log(JSON.stringify(await probeNativeHandlers(), null, 2))

// Author: Associate-GPT 2026-11-01T03:38-06:00
// Edited by: Partner-GPT 2026-11-01T05:26-06:00 — literal legacy-view seeding for independent R79 consumption.
// Native-v1 oracle for M1g. No current ICM mapper, reader, compiler, or A1 worktree imports.
// Only fixture rows/currency and explicit initial legacy views are supplied here;
// real pinned handlers create every new management application fact.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { pathToFileURL } from "node:url"

import { V1_ORACLE_PIN, v1PhaseOracle } from "./v1-phase-oracle"

export const NATIVE_V1_PIN = V1_ORACLE_PIN
// The configured pinned oracle (tests/v1-phase-oracle.ts), read when the harness loads so an unset
// variable fails that test, naming it; its own git diff below proves the checkout untouched.
const source = () => v1PhaseOracle()
export const nativeUsage = {
    input: 10_000,
    output: 1,
    reasoning: 0,
    cache: { read: 0, write: 0 },
}
export const nativeIdentity = { providerId: "test", modelId: "model", apiModelId: "test-api" }
export const nativeLogger: any = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    forSession: () => nativeLogger,
}
const unexpected = async (): Promise<never> => {
    throw new Error("M1g fixture attempted an unexpected host/model/notification call")
}
let pending: ReturnType<typeof load> | undefined
async function load() {
    assert.equal(process.env.ICM_TEST_XDG_ISOLATED, "1", "xdg-isolate must precede imports")
    // This is an exact Git-blob comparison BEFORE imports, not trust in the checkout's HEAD.
    execFileSync(
        "git",
        [
            "diff",
            "--exit-code",
            NATIVE_V1_PIN,
            "--",
            "lib",
            "package.json",
            "package-lock.json",
            "tests/ordinary-epoch-fixture.ts",
        ],
        { cwd: source(), stdio: "pipe" },
    )
    const names = [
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
        "lib/state/current-compression.ts",
        "lib/tools/compress.ts",
        "lib/tools/execute.ts",
        "lib/state/persistence.ts",
        "lib/state/fingerprints.ts",
        "lib/state/migration.ts",
        "lib/state/staged-queue.ts",
        "lib/state/bind.ts",
        "lib/messages/overflow-protection.ts",
        "tests/ordinary-epoch-fixture.ts",
    ]
    const modules = await Promise.all(
        names.map((file) => import(pathToFileURL(`${source()}/${file}`).href)),
    )
    return Object.assign({}, ...modules) as Record<string, any>
}

export const nativePart = (sessionID: string, messageID: string, key: string, body: object) => ({
    id: `prt_${messageID}_${key}`,
    sessionID,
    messageID,
    ...body,
})
export function nativeUser(
    sessionID: string,
    id: string,
    seq: number,
    text: string,
    synthetic = false,
) {
    return {
        info: {
            id,
            sessionID,
            role: "user",
            agent: "build",
            model: { providerID: "test", modelID: "model" },
            time: { created: seq },
        },
        parts: [
            nativePart(sessionID, id, "text", {
                type: "text",
                text,
                ...(synthetic ? { synthetic: true } : {}),
            }),
        ],
    }
}
export function nativeTool(
    callID: string,
    tool: string,
    input: object,
    output: string,
    seq: number,
    metadata = {},
) {
    return {
        type: "tool",
        callID,
        tool,
        state: {
            status: "completed",
            input: structuredClone(input),
            title: tool,
            metadata,
            output,
            time: { start: seq, end: seq + 1 },
        },
    }
}
export function nativeAssistant(
    sessionID: string,
    id: string,
    seq: number,
    content: object[],
    parentID: string,
) {
    return {
        info: {
            id,
            sessionID,
            role: "assistant",
            parentID,
            agent: "build",
            mode: "build",
            providerID: "test",
            modelID: "model",
            path: { cwd: "", root: "" },
            cost: 0,
            tokens: structuredClone(nativeUsage),
            time: { created: seq, completed: seq + 1 },
            finish: "stop",
        },
        parts: [
            nativePart(sessionID, id, "start", { type: "step-start" }),
            ...content.map((body, index) => nativePart(sessionID, id, String(index), body)),
            nativePart(sessionID, id, "finish", {
                type: "step-finish",
                reason: "stop",
                cost: 0,
                tokens: structuredClone(nativeUsage),
            }),
        ],
    }
}

export async function nativeV1Harness(raw: any[]) {
    const v1 = await (pending ??= load())
    const sessionID = raw[0].info.sessionID
    let state = v1.createSessionState()
    const config = structuredClone(v1.defaultConfig)
    config.manageNotification = "off"
    config.compactionAuto = false
    config.contextAwareness.stepProtection = 0
    config.stepProtection.enabled = false
    config.tools.settings.appliedCallPlaceholders = false
    const prime = async () => {
        Object.assign(state, {
            sessionId: sessionID,
            agentName: "build",
            modelContextLimit: 20_000,
            modelInputLimit: 20_000,
        })
        Object.assign(state.contextAwareness, {
            activated: true,
            managementPhaseActive: true,
            lastTokenCount: 10_000,
            usableCapacity: 20_000,
        })
        const assistants = raw.filter((message) => message.info.role === "assistant")
        await v1.establishExactOwningCurrency(
            state,
            assistants.map((m) => m.info.id),
            nativeIdentity,
        )
        v1.establishExactAcceptedReading(state, assistants.at(-1), nativeIdentity)
    }
    await v1.checkSession(state, nativeLogger, raw)
    await prime()
    const refresh = () => {
        v1.assignMessageRefs(state, raw)
        const compression = v1.deriveCurrentCompressionSnapshot(state, raw)
        v1.syncToolCache(state, config, nativeLogger, raw, compression.view.omittedMessageIds)
        v1.buildToolIdList(state, raw, nativeLogger, compression.view.omittedMessageIds)
        const regions = v1.buildAsyncRegionContext(state, raw, undefined, compression)
        const chronology = v1.stepChronology(state, raw, compression.view.omittedMessageIds)
        v1.insertManagementContext(state, config, nativeLogger, structuredClone(raw), {
            context: regions,
            deliverySteps: chronology.stepAtMessage,
        })
    }
    const context = {
        client: {
            session: {
                messages: async () => ({ data: structuredClone(raw) }),
                get: async () => ({ data: { id: sessionID } }),
                prompt: unexpected,
            },
            tui: { showToast: unexpected },
        },
        getState: () => state,
        logger: nativeLogger,
        config,
        workingDirectory: "",
    }
    function storeReturn(callID: string, output: unknown): string {
        assert.equal(typeof output, "string", "retain the actual native tool return")
        const calls = raw
            .flatMap((m) => m.parts)
            .filter((p) => p.type === "tool" && p.callID === callID)
        assert.equal(calls.length, 1)
        calls[0].state.output = output
        return output as string
    }
    refresh()
    return {
        raw,
        config,
        get state() {
            return state
        },
        seedLegacyBlock(
            block: { id: number; anchorMessageId: string; storedSummary: string },
            floor: string[] = [],
            highWater = block.id,
        ) {
            const record = {
                kind: "legacy-compress",
                createdBlockId: block.id,
                anchorMessageId: block.anchorMessageId,
                storedSummary: block.storedSummary,
                consumedBlocks: [],
                commit: { kind: "legacy-unanchored" },
                forkLineage: [],
                originProof: {
                    kind: "legacy-migration",
                    originMigrationFingerprint: v1.computeOriginMigrationFingerprint({
                        legacyBlockId: block.id,
                        anchorMessageId: block.anchorMessageId,
                        storedSummary: block.storedSummary,
                        legacyFloorEvidence: floor,
                    }),
                },
                recordIntegrityFingerprint: "",
            }
            record.recordIntegrityFingerprint = v1.recomputeRecordIntegrity(record)
            state.outputAuthority.records = [record]
            state.outputAuthority.legacyCompressedMessageIds = [...floor]
            state.outputAuthority.nextCompressBlockId = highWater + 1
            refresh()
        },
        async batch(
            args: object,
            stage: { messageID: string; callID: string },
            execute: { messageID: string; callID: string },
        ) {
            state.contextAwareness.managementPhaseActive = true
            refresh()
            const staged = storeReturn(
                stage.callID,
                await v1.createCompressTool(context).execute(args, { sessionID, ...stage }),
            )
            assert.equal(state.stagedOps.length, 1, `native staging must succeed: ${staged}`)
            const executed = storeReturn(
                execute.callID,
                await v1.createExecuteTool(context).execute({}, { sessionID, ...execute }),
            )
            assert.equal(state.stagedOps.length, 0, `native execution must apply: ${executed}`)
            return { staged, executed }
        },
        /** Conditional queue/bind contract, not public compress admission. The public
         * empty-removal guard is separately required to refuse this product-only range. */
        async productIntent(
            anchorMessageId: string,
            summary: string,
            stage: { messageID: string; callID: string },
            execute: { messageID: string; callID: string },
        ) {
            state.contextAwareness.managementPhaseActive = true
            refresh()
            const authoredKey = v1.resolveAuthoredKey(
                raw,
                stage.messageID,
                "compress",
                stage.callID,
            )
            assert.ok(authoredKey)
            v1.stageOperation(state, {
                tool: "compress",
                anchorMessageId,
                expandedSummary: summary,
                consumedBlockIds: [1],
                manageableToolIds: [],
                manageableMessageIds: [],
                preserveCallIds: [],
                outputAuthorityEvidence: { messagePreserveIds: [], externalBases: [] },
                authoredKey,
                newSummaryTokens: 0,
                liveRemoved: null,
                plannedDelta: 0,
                guardCurrentTurn: config.protectedUserMessages,
                origins: new Map(),
                semanticGuard: {
                    inRangeBlockCount: 1,
                    carriedBlockCount: 0,
                    replacedAny: true,
                    inRangeBlockAnchors: [anchorMessageId],
                    authoredBodyEmpty: false,
                },
            })
            assert.equal(state.stagedOps.length, 1)
            v1.recomposeStagedPlan(state, raw, v1.resolveQueueCurrencyIdentity(state, config, raw))
            const executed = storeReturn(
                execute.callID,
                await v1.createExecuteTool(context).execute({}, { sessionID, ...execute }),
            )
            assert.equal(state.stagedOps.length, 0, executed)
            return { staged: "internal queue contract; no public compress result", executed }
        },
        async restart() {
            assert.equal(await v1.saveSessionState(state, nativeLogger, raw), true)
            const empty = v1.createSessionState()
            await v1.ensureSessionInitialized(empty, sessionID, nativeLogger, raw)
            assert.equal(empty.persistedStateUnreadable, null)
            state = empty
            await prime()
            refresh()
        },
        revertFrom(seq: number) {
            for (let index = raw.length - 1; index >= 0; index--)
                if (raw[index].info.time.created >= seq) raw.splice(index, 1)
            v1.rebuildNumberingIfDeleted(state, raw)
        },
        snapshot() {
            return v1.deriveCurrentCompressionSnapshot(state, raw)
        },
        graph() {
            const snapshot = v1.deriveCurrentCompressionSnapshot(state, raw)
            return {
                ...state.outputAuthority,
                records: state.outputAuthority.records.filter((record: any) =>
                    snapshot.commitSurvives(record.commit),
                ),
            }
        },
        render() {
            const messages = structuredClone(raw)
            v1.applyManagement(state, nativeLogger, config, messages)
            return messages
        },
    }
}

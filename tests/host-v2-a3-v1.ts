// Source-qualified A3 oracle, NOT a whole v1 transform/runtime packet. No v2 policy,
// mapper, phase extraction or notice producer supplies an expected result here.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { pathToFileURL } from "node:url"
import ts from "typescript"

export const A3_V1_PIN = "92e6c4f4528ee08ebfd58f9c5d9dd90db4ef6d8e"
/** The Core commit whose conversion/identity sources the A3 host executes: ICM's minimum Core.
 * CP-ctx-087 C13: acf-main-v2's errored-label landing (CP-ocp-097 17.44), the merge of 69f13f2435 onto
 * 2ec7a83d48; its product source equals the qualified 29a271cf562a. Bump here when the minimum Core moves. */
export const A3_HOST_PIN = "07c901eb815620740f5316ce21cf87d51d9a69a6"
export const A3_HOST = "C:/ai-work/DTD/opencode-pr/opencode_main"
export const hostSource = (path: string) =>
    execFileSync("git", ["show", `${A3_HOST_PIN}:${path}`], { cwd: A3_HOST, encoding: "utf8" })

export async function loadA3V1(root: string) {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim()
    assert.equal(git("diff", A3_V1_PIN, "--", "lib", "package.json", "package-lock.json"), "",
        "the external oracle's tracked source/dependency declarations must match pinned v1")
    const hashes: Record<string, string> = {}
    for (const path of ["lib/hooks.ts", "lib/messages/sync.ts", "lib/messages/inject.ts",
        "lib/messages/stored-notices.ts", "lib/state/notice-delivery.ts"]) {
        hashes[path] = git("rev-parse", `${A3_V1_PIN}:${path}`)
        assert.equal(git("hash-object", path), hashes[path], `external blob: ${path}`)
    }
    const modules = await Promise.all([
        "state/state", "config", "messages/sync", "hooks", "state/notice-delivery",
        "messages/inject", "messages/stored-notices", "messages/notice", "shared-utils",
        "state/persistence", "request-mode", "state/ordinary-counter-epoch",
        "state/ordinary-accounting", "state/utils", "message-ids", "state/current-compression",
        "messages/target-classification", "messages/topology-adapter", "messages/async-task-return",
        "messages/overflow-protection", "messages/utils", "state/reading-provenance", "state/tool-cache", "tools/prune",
        "accounting/registry", "accounting/legacy-body-counter", "state/staged-queue",
        "state/phase-lifecycle", "state/context-count",
    ].map((path) => import(pathToFileURL(`${root}/lib/${path}.ts`).href)))
    const [factory, configuration, sync, hooks, delivery, inject, stored, notice, shared,
        persistence, mode, epoch, ordinary, chronology, ids, compression, targets, topology,
        callbacks, overflow, messageUtils, provenance, toolCache, prune, registry, legacy, queue, lifecycle, capacity] = modules
    const text = git("show", `${A3_V1_PIN}:lib/hooks.ts`)
    // Execute exact, qualified transform glue instead of reimplementing its turn flags,
    // post-injection cleanup or the first-sight/store ordering in this test oracle.
    const span = (start: string, end: string, source = text) => {
        assert.equal(source.split(start).length, 2, `unique start: ${start}`)
        const lo = source.indexOf(start), hi = source.indexOf(end, lo)
        assert.ok(hi > lo, `ordered end: ${end}`)
        return source.slice(lo, hi)
    }
    const compile = (body: string, bindings: Record<string, unknown>) => {
        const js = ts.transpileModule(`async function run(state, config, slog, output) { ${body} }`, {
            compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
        }).outputText
        return new Function(...Object.keys(bindings), `${js}; return run`)(...Object.values(bindings))
    }
    const observe = compile(span("state.historyHoldsNotice = historyHoldsNotice(output.messages)",
        "// CP-038 QF-4 - the `reset` row" ) + "\nreturn isNewTurn", {
        historyHoldsNotice: notice.historyHoldsNotice,
        beginNoticePreparation: delivery.beginNoticePreparation,
        markPersistPending: persistence.markPersistPending,
        observeTerminalAssistant: hooks.observeTerminalAssistant,
        getLastUserMessage: shared.getLastUserMessage,
    })
    const finish = compile(span("observeNoticePresentation(state, output.messages)",
        "// Insert <icm-id> tags into each message"), {
        observeNoticePresentation: delivery.observeNoticePresentation,
        insertManagementContext: inject.insertManagementContext,
        effectiveDelivery: (await import(pathToFileURL(`${root}/lib/request-context.ts`).href)).effectiveDelivery,
        storePreparedNotice: stored.storePreparedNotice,
        asyncRegionListInput: undefined, asyncRegionListEvidenceReadFailed: undefined,
        observedActiveTable: undefined, topologyBlock: undefined,
    })
    const finishHistory = compile(`const { asyncRegionListInput, observedActiveTable, topologyBlock } = output;
        const asyncRegionListEvidenceReadFailed = false;\n` + span("observeNoticePresentation(state, output.messages)",
        "// Insert <icm-id> tags into each message"), {
        observeNoticePresentation: delivery.observeNoticePresentation,
        insertManagementContext: inject.insertManagementContext,
        effectiveDelivery: (await import(pathToFileURL(`${root}/lib/request-context.ts`).href)).effectiveDelivery,
        storePreparedNotice: stored.storePreparedNotice,
    })
    const entry = compile(span("state.managementPhaseEntryThisStep =\n",
        "syncToolCache(state, config, slog"), {})
    const settleOverflowFailure = new Function("settleFailedManagementAttempt", `return function(state, logger, error) {
        ${span('settleFailedManagementAttempt(state, logger, { stage: "overflow-commit", error })', "\n        return null")}
    }`)(queue.settleFailedManagementAttempt) as (state: any, logger: any, error: unknown) => void
    const injection = git("show", `${A3_V1_PIN}:lib/messages/inject.ts`)
    const disposition = ts.transpileModule(
        span("const getThresholdPct = ", "\n// Compute remaining tokens", injection) +
        span("const resolvePostOverflowDisposition = (", "\nexport const insertManagementContext", injection), {
            compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
        }).outputText
    // The exact private v1 resolver, with its actual threshold/PATH A/lifecycle dependencies.
    // No native producer flag is replaced by this separate oracle's declared input state.
    const resolveDisposition = new Function("getCapacityThresholdPct", "capacityPathAHolds",
        "stayOpenManagementPhase", "clearTurnBoundary", `${disposition}; return resolvePostOverflowDisposition`)(
        capacity.getCapacityThresholdPct, inject.capacityPathAHolds,
        lifecycle.stayOpenManagementPhase, lifecycle.clearTurnBoundary,
    ) as (state: any, policy: any, logger: any) => void
    let comparisons = 0
    return {
        evidence: { pin: A3_V1_PIN, root, hashes, hostPin: A3_HOST_PIN },
        configuration, factory, persistence, settleOverflowFailure, resolveDisposition,
        // Actual pinned public entry points for the small full-transform floor witness. The
        // existing prepare/prepareHistory slices above are NOT a floor-application oracle.
        transform: hooks.createChatMessageTransformHandler,
        prune: prune.createPruneTool,
        registry: registry.createOrdinaryCounterRegistry,
        legacyCounter: legacy.LEGACY_BODY_COUNTER,
        prepared: (state: any, row: string, model = { providerID: "test", id: "model", api: { id: "model" } }) => provenance.createReadingProvenanceHandler(new Map([[state.sessionId, state]]))({
            sessionID: state.sessionId, assistantMessageID: row,
            model,
        }),
        /** Phase B: actual pinned v1 accounting/reconciliation + mode/notice producers over
         * independently authored v1 history and usage. No v2 projection or policy is an input.
         * v1's historical tag/future-injection approximations remain visible in evidence (R70). */
        async prepareHistory(state: any, config: any, logger: any, messages: any[], row: string,
            policy: "allow" | "refuse", store: (input: any) => Promise<"stored" | "existing" | "refused">) {
            Object.assign(state.requestContext, { responseID: row, purpose: "prompt", requestOnly: policy,
                servingModel: { providerID: "test", modelID: "model" }, store })
            mode.resolveRequestMode(state, config)
            const output: any = { messages: structuredClone(messages) }
            ids.assignMessageRefs(state, output.messages)
            const clock = chronology.stepChronology(state, output.messages, new Set(), { includeToolParts: true })
            state.currentStep = clock.total
            const isNewTurn = await observe(state, config, logger, output)
            await ordinary.prepareOrdinaryDependencies(state, sync.selectProviderReading(output.messages))
            const freeze = hooks.updateContextUsage(state, config, logger, output.messages, new Set(), isNewTurn)
            hooks.preflightOverflowAccounting(state, config, logger, output.messages)
            hooks.enterCapacityPhaseOnFigure(state, config, logger, freeze)
            await entry(state, config, logger, output)
            toolCache.syncToolCache(state, config, logger, output.messages, new Set(), null)
            messageUtils.buildToolIdList(state, output.messages, logger, new Set())
            const snapshot = compression.deriveCurrentCompressionSnapshot(state, output.messages)
            const active = targets.buildManagementActiveView(state, output.messages, snapshot.raw.toolsByCallId.keys(),
                state.overflowWithheldCallIds, snapshot)
            const classifications = callbacks.classifyAsyncCallbacks(output.messages)
            const regions = targets.buildAsyncRegionContext(state, output.messages, classifications, snapshot)
            const regionActive = new Map()
            for (const [id, verdict] of classifications) if (verdict.kind === "classified") {
                const found = targets.materializeRegionAt(regions, id, verdict.value.regionTag, `${id}:${verdict.value.regionTag}`)
                if (found.resolution.kind !== "absent") regionActive.set(found.resolution.key, found.active)
            }
            output.asyncRegionListInput = { context: regions, deliverySteps: clock.stepAtMessage }
            output.observedActiveTable = active
            if (state.contextAwareness.managementPhaseActive ||
                (state.assessmentCheckpointActive && config.contextAwareness.topologyAtCheckpoint)) {
                const value = topology.buildTopologyView({ state, presented: output.messages, raw: output.messages,
                    activeTable: active, activeBlocks: snapshot.view.activeBlocks,
                    callbacks: topology.callbackVerdictsFrom(classifications), regionActive,
                    enabled: { prune: true, distill: true }, protectedTools: config.tools.settings.protectedTools,
                    protectedDistilledOutputs: config.protectedDistilledOutputs,
                    protectedCompressedBlocks: config.protectedCompressedBlocks,
                    toolStepByPart: chronology.toolStepsByPartKey(clock),
                    omitBodyProtected: !state.contextAwareness.managementPhaseActive, noticeDelivery: policy })
                output.topologyBlock = value.block
                if (state.contextAwareness.managementPhaseActive) state.observationSpine = value.spine
            }
            messageUtils.capturePresentationCoordinate(state, output.messages)
            const length = output.messages.length
            const projection = overflow.projectOverflow(state, config, output.messages, new Set())
            await finishHistory(state, config, logger, output)
            comparisons++
            return { tail: output.messages.slice(length).map((message: any) => message.parts
                .filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n")),
                projection, topology: output.topologyBlock }
        },
        async prepare(state: any, config: any, logger: any, messages: any[], row: string,
            policy: "allow" | "refuse", store: (input: any) => Promise<"stored" | "existing" | "refused">,
            hideKey?: string) {
            Object.assign(state.requestContext, { responseID: row, purpose: "prompt", requestOnly: policy,
                servingModel: { providerID: "test", modelID: "model" }, store })
            mode.resolveRequestMode(state, config)
            const output = { messages: structuredClone(messages) }
            const isNewTurn = await observe(state, config, logger, output)
            // DELIBERATE governing-figure fixture, not provider accounting: a neutral, unchanged
            // 1,000-token reading keeps accumulation arithmetic out of this M2a-independent slice.
            const identity = { providerId: "test", modelId: "model", apiModelId: null }
            const outcome = sync.computeReconciliation({ state, config,
                policy: configuration.ensureEnrolledContextAwarenessPolicy(state, config.contextAwareness, () => {}),
                messages: [{ info: { id: "msg_figure", role: "assistant", tokens: {
                    input: 999, output: 1, reasoning: 0, cache: { read: 0, write: 0 },
                } }, parts: [] }], compressionOmittedMessageIds: new Set(), isNewTurn,
                ordinaryCurrency: { identity, epoch: epoch.buildOrdinaryCounterEpoch(identity), relation: "same",
                    requestMismatch: false, preserveLegacyBaseline: true, binding: null },
            })
            assert.equal(outcome.readingUsable, true, "positive external reconciliation actually ran")
            hooks.applyContextUsageTransition(state, outcome.transition)
            hooks.enterCapacityPhaseOnFigure(state, config, logger, false)
            await entry(state, config, logger, output)
            // Fixture final-view removal happens AFTER raw-history observation, just like
            // v1's management/withholding interval. Neither absence nor an ack is first sight.
            if (hideKey) output.messages = output.messages.filter((message) => message.info.notice?.key !== hideKey)
            const length = output.messages.length
            await finish(state, config, logger, output)
            comparisons++
            return {
                tail: output.messages.slice(length).map((message: any) =>
                    message.parts.filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n")),
                decision: { checkpointFired: outcome.diagnostics.checkpointFired,
                    assessmentClosed: outcome.diagnostics.assessmentClosed,
                    exited: outcome.diagnostics.exited, exitTier: outcome.diagnostics.exitTier },
            }
        },
        comparisons: () => comparisons,
    }
}

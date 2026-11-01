// Source-qualified A3 oracle, NOT a whole v1 transform/runtime packet. No v2 policy,
// mapper, phase extraction or notice producer supplies an expected result here.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { pathToFileURL } from "node:url"
import ts from "typescript"

export const A3_V1_PIN = "92e6c4f4528ee08ebfd58f9c5d9dd90db4ef6d8e"
export const A3_HOST_PIN = "56e72bb8c8"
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
    ].map((path) => import(pathToFileURL(`${root}/lib/${path}.ts`).href)))
    const [factory, configuration, sync, hooks, delivery, inject, stored, notice, shared,
        persistence, mode, epoch] = modules
    const text = git("show", `${A3_V1_PIN}:lib/hooks.ts`)
    // Execute exact, qualified transform glue instead of reimplementing its turn flags,
    // post-injection cleanup or the first-sight/store ordering in this test oracle.
    const span = (start: string, end: string) => {
        assert.equal(text.split(start).length, 2, `unique start: ${start}`)
        const lo = text.indexOf(start), hi = text.indexOf(end, lo)
        assert.ok(hi > lo, `ordered end: ${end}`)
        return text.slice(lo, hi)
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
    const entry = compile(span("state.managementPhaseEntryThisStep =\n",
        "syncToolCache(state, config, slog"), {})
    let comparisons = 0
    return {
        evidence: { pin: A3_V1_PIN, root, hashes, hostPin: A3_HOST_PIN },
        configuration, factory,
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

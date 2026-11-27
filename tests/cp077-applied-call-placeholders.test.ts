import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { execFileSync } from "node:child_process"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import ts from "typescript"
import { resolve, dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { applyDeclarations } from "./cp065-barrier-replica"
import { cold, toolPart } from "./cp054-production-fixture"
import { fixture, render, compress, distill, execute, findTool, SUMMARY, DISTILLATION, appendText, appendExecute } from "./cp077-fixture"
import { appliedCallKey, deriveAppliedCallIndex, withAppliedCallPlaceholders, applyAppliedCallPlaceholders,
    appliedSummaryPlaceholder, APPLIED_DISTILLATION_PLACEHOLDER, buildRawMessageIndex,
    appliedCallInputRestorations, type AppliedCallEntry } from "../lib/messages/active-representation"
import { candidateCommitSurvival } from "../lib/state/output-authority-candidate-render"
import { computeOrderedPartIdsFingerprint } from "../lib/state/fingerprints"
import { applyManagement } from "../lib/messages/apply-management"
import { snapshotPersistedSessionState } from "../lib/state/persistence"
import { computeJournalReconciliation } from "../lib/messages/journal-reconciliation"
import { resolveRemovedMassRepresentation, computeLiveRemoved } from "../lib/tools/compress"
import { renderIcmSystemPrompt } from "../lib/hooks"
import { installStagedQueue, prepareDegradedCommitCandidate, prepareStagedQueue, valueQueueApplication } from "../lib/state/staged-queue"
import { bindPreparedQueue, resolveRequestTailBoundary } from "../lib/state/bind"
import { measureMessageTokensFor } from "../lib/tools/compress"
import { activeOrdinaryCounter, countBody } from "../lib/state/ordinary-accounting"
import { resolveOverflowTokenCounter } from "../lib/token-utils"
import { appliedCallCountingFor } from "../lib/messages/overflow-currency"
import { resolveQueueCurrencyIdentity, resolveStepOverflowCounter } from "../lib/messages/overflow-protection"
import { callbackEnvelopePrefix, callbackEnvelopeSuffix, classifyAsyncCallbacks } from "../lib/messages/async-task-return"
import { message, text } from "./cp054-production-fixture"
import { renderSystemPrompt, processConditionals } from "../lib/prompts"
import { MODE_OPTIMIZE } from "../lib/prompts/_codegen/mode-optimize.generated"
import { ASSESSMENT_CHECKPOINT_PROTOCOL } from "../lib/prompts/_codegen/assessment-checkpoint-protocol.generated"
import { COMPRESS_PLACEHOLDER_COPY_REFUSAL, validateCompressArgs, isAppliedCallPlaceholder } from "../lib/tools/compress-utils"
import { DISTILL_PLACEHOLDER_COPY_REFUSAL } from "../lib/tools/distill"
import { createPruneTool, createCompressTool } from "./kernel-tool-context"
import { handleQueueClear } from "../lib/commands/queue-clear"
import { closeOrdinaryManagementPhase } from "../lib/state/phase-lifecycle"
import { analyzeTokens } from "../lib/commands/context"
import { createCertifiedSiblingPresenter, createCertifiedSiblingValuer } from "../lib/messages/certified-closure-valuation"
import { defaultConfig, deepCloneConfig, validateConfigTypes, hostAgentPermissions, getConfig } from "../lib/config"
import { beforeCp077, CP077_INSERTION } from "./cp077-prompt-fences"
import { beforeCp080 } from "./cp080-prompt-fences"
import { CP090_RENDERS } from "./cp090-prompt-fences"
import { CP090_R8_RENDERS } from "./cp090-r8-prompt-fences"
import { beforeCp091 } from "./cp091-prompt-fences"
import { saveSessionState } from "./v1-sidecar-save"

const cp = appliedSummaryPlaceholder(1)
const dp = APPLIED_DISTILLATION_PLACEHOLDER
/** CP-ctx-077's forms, which CP-ctx-083 replaced in presentation but the guard still refuses. */
const OLD_CP = "[Applied as block b1; summary text omitted]"
const OLD_DP = "[Applied to this target; distillation text omitted]"
const counting = { counter: resolveOverflowTokenCounter({ modelId: "gpt-5.5" }) }
const index = (f: ReturnType<typeof fixture>, raw = f.raw) => deriveAppliedCallIndex(
    f.state.outputAuthority, f.state.manage.regionRevisions,
    candidateCommitSurvival(buildRawMessageIndex(raw), computeOrderedPartIdsFingerprint),
)
const source = (file: string, commit = "c2cfa13") => execFileSync("git", ["show", `${commit}:${file}`], { encoding: "utf8", cwd: resolve(import.meta.dirname, "..") })
const input = (messages: any[], call = "compress-call") => findTool(messages, call).state.input
/** CP-ctx-088 C1: what an applied compress call shows for stored input `raw` applied as `bN`. */
const shownCompress = (raw: any, n = 1) => {
    const { summary: _summary, ...content } = raw.content
    const { applied_as: _raw, ...rest } = raw
    return { ...rest, content, applied_as: `b${n}` }
}
/** The C1 form: no summary, the real block, `applied_as` written last. */
const assertShown = (value: any, n = 1, message?: string) => {
    assert.equal(value.content.summary, undefined, message)
    assert.equal(value.applied_as, `b${n}`, message)
    assert.equal(Object.keys(value).at(-1), "applied_as", message)
}

describe("CP077 E1 — application and presentation", () => {
    it("T-1 completed compress declares the part and survives refuse; removing declare restores full text", async () => {
        const f = fixture()
        await compress(f)
        findTool(f.raw, "execute-call").state.input = { continuity: "This continuity must remain exactly as written." }
        await execute(f)
        const stored = structuredClone(f.raw)
        const declared = new Set<string>()
        // No deep fixture clone: ownership must detach the actual borrowed host objects.
        const presented = [...f.raw]
        assert.equal(findTool(presented, "compress-call"), findTool(f.raw, "compress-call"))
        applyManagement(f.state, f.logger, f.config, presented, { authoritative: true },
            (ids) => ids.forEach((id) => declared.add(id)))
        assertShown(input(presented))
        // Serialized bytes, not deep equality alone: key order is part of what the model reads.
        assert.equal(JSON.stringify(input(presented)), JSON.stringify(shownCompress(input(stored))))
        assert.deepEqual(input(presented, "execute-call"), input(stored, "execute-call"))
        assert.deepEqual(findTool(presented, "prune-call"), findTool(stored, "prune-call"))
        assertShown(input(applyDeclarations(stored, presented, declared) as any[]))
        assert.ok(declared.has("p-compress-call"))
        declared.delete("p-compress-call")
        assert.equal(input(applyDeclarations(stored, presented, declared) as any[]).content.summary, SUMMARY)
        assert.deepEqual(f.raw, stored, "host transcript never mutated")
    })

    it("T-2 and T-3 positive: all targets applied, even identical distillations; boundaries and IDs survive", async () => {
        const f = fixture()
        for (const id of ["keepAA", "bodyBB"]) findTool(f.raw, id).state.output = `BEGIN ${id}\n${findTool(f.raw, id).state.output}\nEND ${id}`
        const targets = ["keepAA", "bodyBB"].map((id) => ({ id: f.outputRef(id), distillation: DISTILLATION,
            extractions: [{ startString: `BEGIN ${id}`, endString: `END ${id}` }] }))
        await distill(f, targets)
        await execute(f, true)
        const presented = render(f, f.raw)
        assert.deepEqual(input(presented, "distill-call"), { targets: targets.map((t) => ({ ...t, distillation: dp })) })
        assert.equal(index(f).get(appliedCallKey("body-author", "p-distill-call", "distill-call"))?.distillRevisionCount, 2)
        assert.ok(findTool(presented, "bodyBB").state.output.includes(DISTILLATION))
    })

    for (const scenario of ["a-superseded", "b-identical-failed", "c-extracted-fragment", "d-wrong-parent", "e-duplicate"]) {
        it(`T-3 ${scenario}: a confusable partial call stays entirely verbatim`, async () => {
            const f = fixture()
            const good = f.outputRef("bodyBB")
            let bad = scenario === "e-duplicate" ? good : scenario === "d-wrong-parent" ? "msg9999-bodyBB" : "msg9999-absent"
            const target = { id: good, distillation: DISTILLATION }
            let targets = [target, { id: bad, distillation: DISTILLATION }]
            if (scenario === "a-superseded") targets = [{ id: f.outputRef("keepAA"), distillation: DISTILLATION }, target]
            if (scenario === "c-extracted-fragment") {
                // The failed target's text is in the successful target's EXTRACTED bytes, not its distillation.
                findTool(f.raw, "bodyBB").state.output = `BEGIN ${DISTILLATION} END`
                targets = [{ ...target, distillation: SUMMARY, extractions: [{ startString: "BEGIN", endString: "END" }] } as any,
                    { id: bad, distillation: DISTILLATION }]
            }
            await distill(f, targets)
            if (scenario === "a-superseded") {
                f.raw.find((m) => m.info.id === "body-author")!.parts.push(toolPart("later-distill", "extract-distill", "") as any)
                await distill(f, [target], "later-distill")
            }
            await execute(f, true)
            assert.deepEqual(input(render(f, f.raw), "distill-call"), { targets })
            if (scenario === "a-superseded") assert.equal(input(render(f, f.raw), "later-distill").targets[0].distillation, dp)
        })
    }

    it("T-3 f: rebuilt message numbers change neither qualifying nor partial outcomes", async () => {
        const f = fixture()
        await distill(f)
        await execute(f, true)
        const call = findTool(f.raw, "distill-call")
        const original = render(f, f.raw)
        call.state.input.targets[0].id = "msg9911-bodyBB"
        f.state.messageRefs.byRawId.clear()
        f.state.messageRefs.byRef.clear()
        assert.equal(input(render(f, f.raw), "distill-call").targets[0].distillation, dp)
        call.state.input.targets.push({ id: "msg9912-bodyBB", distillation: DISTILLATION })
        assert.deepEqual(input(render(f, f.raw), "distill-call"), call.state.input)
        assert.equal(input(original, "distill-call").targets[0].distillation, dp)
    })

    it("T-4 cleared, phase-discarded and rejected calls keep full authored inputs", async () => {
        for (const reason of ["cleared", "discarded", "rejected"]) {
            const f = fixture()
            if (reason === "rejected") {
                const args = { topic: "invalid", content: { startId: "msg9998", endId: "msg9999", summary: SUMMARY } }
                findTool(f.raw, "compress-call").state.input = args
                f.ready(); await f.own("compress-author")
                await assert.rejects(async () => createCompressTool(f.context).execute(args,
                    f.callContext("compress-author", "compress-call")), /not available in the current conversation/)
                findTool(f.raw, "compress-call").state.status = "error"
            } else {
                await compress(f)
                if (reason === "cleared") assert.equal(handleQueueClear(f.state, [], f.logger, f.raw, f.config).success, true)
                else closeOrdinaryManagementPhase(f.state)
            }
            assert.equal(f.state.stagedOps.length, 0)
            assert.equal(index(f).size, 0)
            assert.deepEqual(input(render(f, f.raw)), input(f.raw), reason)
        }
    })

    it("T-4 a real applied compress subsumes a distillation without placeholdering its unapplied author", async () => {
        const f = fixture()
        await distill(f)
        const result: any = await f.compress([], "R1", "R2", false, SUMMARY)
        assert.ok(!result?.isError, JSON.stringify(result))
        assert.equal(f.state.stagedOps.length, 2)
        await execute(f)
        assert.equal(f.state.outputAuthority.records.length, 1, "the containing compress was actually installed")
        assert.equal(index(f).get(appliedCallKey("body-author", "p-distill-call", "distill-call")), undefined)
        assert.deepEqual(input(render(f, f.raw), "distill-call"), input(f.raw, "distill-call"))
    })

    // ICM 3.x: v1's `applyQueueOnOverflowPreflight`, which T-5 drove, was removed from the line.
    // The case runs the v2 floor's tier-zero bind (`host/v2/floor.ts` `projectQueue`: request-tail
    // boundary, path "overflow-preflight") and installs through the shared `installStagedQueue`.
    it("T-5 tier-zero application binds a request-tail commit and gives the identical placeholder", async () => {
        const f = fixture()
        await compress(f)
        f.state.contextAwareness.lastTokenCount = 19_999
        const prepared = prepareStagedQueue(f.state, f.raw, f.logger, measureMessageTokensFor(f.state, new Set()))
        const commitBoundary = resolveRequestTailBoundary(f.raw)
        assert.ok(commitBoundary, "PREMISE: the fixture resolves a request-tail boundary")
        const valuation = { countSummaryTokens: (summary: string) => countBody(activeOrdinaryCounter(f.state), summary),
            valueCertifiedSiblings: createCertifiedSiblingValuer(f.state, f.raw) }
        const bound = bindPreparedQueue({ state: f.state, messages: f.raw, prepared,
            currency: resolveQueueCurrencyIdentity(f.state, f.config, f.raw), commitBoundary, ...valuation,
            path: "overflow-preflight", logger: f.logger })
        assert.ok(bound, "PREMISE: the tier-zero bind produced an exact commit")
        const ready = prepareDegradedCommitCandidate(f.state, prepared, bound)
        const applied = installStagedQueue(f.state, ready, bound, valueQueueApplication(ready, bound, valuation, f.logger), f.logger)
        assert.equal(applied.opCount, 1, "the queued operation was applied")
        assert.equal((f.state.outputAuthority.records[0] as any).commit.kind, "request-tail")
        assertShown(input(render(f, f.raw)))
    })

    it("T-6 speculative compress valuation uses authoritative application identity outside its subset", async () => {
        const f = fixture()
        await compress(f)
        await execute(f)
        const representation = resolveRemovedMassRepresentation(f.state, f.config, f.raw, ["compress-author"], [])!
        assert.ok(representation)
        assertShown(input(representation.removedCopy))
        const broken = structuredClone(f.raw.filter((m) => m.info.id === "compress-author"))
        const subsetIndex = index(f, broken)
        assert.equal(subsetIndex.size, 0)
        applyManagement(f.state, f.logger, f.config, broken, { speculative: true,
            speculativeOmissionOverlay: new Set(), speculativeSurvivalSource: f.raw, appliedCallIndex: subsetIndex })
        const size = (rows: any[]) => JSON.stringify(input(rows)).length
        assert.ok(size(broken) > size(representation.removedCopy), "subset-derived identity over-credits removed mass")
        const valuedOn = computeLiveRemoved(f.state, f.config, f.raw, ["compress-author"], [])!
        const featureOff = deepCloneConfig(f.config)
        featureOff.tools.settings.appliedCallPlaceholders = false
        const valuedOff = computeLiveRemoved(f.state, featureOff, f.raw, ["compress-author"], [])!
        assert.ok(valuedOn && valuedOff)
        assert.ok(valuedOn.liveRemoved < valuedOff.liveRemoved, "the final priced mass, not only its intermediate clone, uses placeholders")
    })

    it("T-7 on/off append-only pairs have the same first application edit; a step-varying placeholder is detected", async () => {
        const f = fixture()
        await compress(f)
        const before = render(f, f.raw)
        const prefix = (a: any[], b: any[]) => JSON.stringify(b.slice(0, a.length)) === JSON.stringify(a)
        const first = (a: any[], b: any[]) => {
            const left = JSON.stringify(a), right = JSON.stringify(b)
            let i = 0
            while (i < Math.min(left.length, right.length) && left[i] === right[i]) i++
            return i
        }
        appendText(f, "before-application")
        assert.ok(prefix(before, render(f, f.raw)))
        const atApplyBefore = render(f, f.raw)
        await execute(f)
        const on = render(f, f.raw)
        f.config.tools.settings.appliedCallPlaceholders = false
        const off = render(f, f.raw)
        assert.equal(first(atApplyBefore, on), first(atApplyBefore, off))
        for (const enabled of [false, true]) {
            f.config.tools.settings.appliedCallPlaceholders = enabled
            const a = render(f, f.raw)
            appendText(f, `after-${enabled}`)
            const b = render(f, f.raw)
            assert.ok(prefix(a, b))
            if (enabled) {
                input(b).applied_as += " step 2"
                assert.equal(prefix(a, b), false, "negative: unstable marker changes an earlier request")
            }
        }
    })

    it("T-7b byte-identical re-distillation moves the first edit only to its staging call", async () => {
        const f = fixture()
        // Build the CURRENT replacement through the public tool, then stage the exact same text again.
        await distill(f)
        await execute(f, true)
        f.raw.find((m) => m.info.id === "body-author")!.parts.push(toolPart("redistill", "extract-distill", "") as any)
        await distill(f, [{ id: f.outputRef("bodyBB"), distillation: DISTILLATION }], "redistill")
        const before = render(f, f.raw)
        // A fresh commit in the existing later execute call is sufficient: it still survives.
        await execute(f)
        const after = render(f, f.raw)
        assert.equal(findTool(before, "bodyBB").state.output, findTool(after, "bodyBB").state.output)
        assert.equal(input(before, "redistill").targets[0].distillation, DISTILLATION)
        assert.equal(input(after, "redistill").targets[0].distillation, dp)
        f.config.tools.settings.appliedCallPlaceholders = false
        const off = render(f, f.raw)
        const restoredBefore = structuredClone(before)
        input(restoredBefore, "distill-call").targets[0].distillation = DISTILLATION
        assert.deepEqual(off, restoredBefore)
    })

    it("T-8 restart from a v7 envelope alone, empty memory, produces identical placeholders", async () => {
        const f = fixture()
        await compress(f)
        await execute(f)
        await saveSessionState(f.state, f.logger, f.raw)
        const restored = await cold(f)
        assert.notEqual(restored.state, f.state)
        assert.deepEqual(render(restored, f.raw), render(f, f.raw))
        assert.equal(snapshotPersistedSessionState(f.state).persistedVersion, 7)
        assert.ok(!JSON.stringify(snapshotPersistedSessionState(f.state)).includes("appliedCall"))
    })

    it("T-9 off messages and system prompt are byte-identical to the pinned base implementation", async () => {
        const f = fixture()
        await compress(f)
        await execute(f)
        f.config.tools.settings.appliedCallPlaceholders = false
        // Run the actual base applyManagement body, using the unchanged dependency contracts.
        const baseFile = resolve(import.meta.dirname, "../lib/messages/apply-management.ts")
        const compiled = ts.transpile(source("lib/messages/apply-management.ts"), { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext })
            .replace(/from "(\.[^"]+)"/g, (_, spec) => `from "${pathToFileURL(resolve(dirname(baseFile), spec + ".ts")).href}"`)
        const base = await import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`)
        const expected = structuredClone(f.raw)
        const now = Date.now
        try { Date.now = () => 1_800_000_000_000; base.applyManagement(f.state, f.logger, f.config, expected) }
        finally { Date.now = now }
        assert.equal(JSON.stringify(render(f, f.raw)), JSON.stringify(expected))
        const flags = { prune: true, compress: true, distill: true, modeOptimize: true, appliedCallPlaceholders: false }
        const template = source("lib/prompts/system.md").split(/\r?\n/).filter((line) => !/^\s*<!--.*-->\s*$/.test(line)).join("\n")
        const mode = MODE_OPTIMIZE.replace("{{assessment-checkpoint-protocol}}", ASSESSMENT_CHECKPOINT_PROTOCOL.trim()).trim()
        // CP-ctx-080's later R-20 wording is inverted exactly; nothing else may differ. CP-ctx-091's
        // later all-mode edits ride both sides: the chain inverts them on the render, beforeCp091 here.
        assert.equal(beforeCp080(renderSystemPrompt(flags)), beforeCp091(processConditionals(template, flags) + "\n\n" + mode))
    })

    it("T-10 undo of an execution returns full input and unmanaged sources", async () => {
        const f = fixture()
        await compress(f); await execute(f)
        assertShown(input(render(f, f.raw)))
        f.raw = f.raw.filter((m) => m.info.id !== "execute-author")
        const after = render(f, f.raw)
        assert.equal(input(after).content.summary, SUMMARY)
        assert.ok(after.some((m) => m.info.id === "R1"))
    })

    // T-11 (v1 graph-fork author-ID remap) retired with the projector, CP-ctx-074 R2. ICM 3.x
    // forks through Core's remap; the reduced-carry replacement is "R47 Core partial-unit
    // negative" in host-v2-r47-fork-units, and R76 accounting tests cover copied bindings.

    it("T-12 keyless legacy and degraded evidence cannot identify an author", async () => {
        const f = fixture()
        await distill(f); await execute(f, true)
        for (const stream of Object.values(f.state.outputAuthority.outputs.revisions)) {
            for (const revision of stream.revisions) delete (revision as any).authoredKey
        }
        assert.equal(index(f).size, 0)
        assert.deepEqual(input(render(f, f.raw), "distill-call"), input(f.raw, "distill-call"))
    })

    it("T-12 historical v6 wrappers and mixed tool/async authored revisions share exact identity", async () => {
        const f = fixture(); await compress(f); await execute(f)
        const current: any = f.state.outputAuthority.records[0]
        f.state.outputAuthority.records = [{ kind: "recorded-v6-exact-compress", record: current } as any]
        assert.equal(index(f).get(appliedCallKey("compress-author", "p-compress-call", "compress-call"))?.compressBlockId, 1)
        // No renderer admission is claimed for this pure historical-reader control.
        const key = { messageId: "body-author", partId: "p-distill-call", callId: "distill-call",
            messageOrdinal: 5, messageCreatedAt: 6, partIndex: 0 }
        const revision: any = { source: "extract-distill", authoredKey: key, commit: current.commit,
            representation: { kind: "extract-distill", text: `[extract-distill output] ${DISTILLATION}` } }
        f.state.outputAuthority.outputs.revisions.bodyBB = { renderFrom: 0, revisions: [revision] }
        ;(f.state.manage.regionRevisions as any)["callback-region"] = [structuredClone(revision)]
        const entry = index(f).get(appliedCallKey(key.messageId, key.partId, key.callId))!
        assert.equal(entry.distillRevisionCount, 2)
        const call: any = toolPart("distill-call", "extract-distill", "", { targets: [
            { id: "msg0001-bodyBB", distillation: DISTILLATION },
            { id: "msg9000-task_result", distillation: DISTILLATION },
        ] })
        assert.deepEqual((withAppliedCallPlaceholders(call, entry, counting)!.state.input as any).targets.map((t: any) => t.distillation), [dp, dp])
        for (const wrong of [{ ...key, messageId: "other" }, { ...key, partId: "other" }, { ...key, callId: "other" }]) {
            assert.equal(index(f).get(appliedCallKey(wrong.messageId, wrong.partId, wrong.callId)), undefined)
        }
        ;(f.state.outputAuthority.records as any)[0] = { ...current, kind: "legacy-compress" }
        assert.equal(index(f).get(appliedCallKey("compress-author", "p-compress-call", "compress-call")), undefined)
    })

    it("T-13 malformed, incomplete and short fields are unchanged without throwing", () => {
        const entry = { compressBlockId: 1, distillRevisionCount: 1, distillProducts: [DISTILLATION] }
        const good: any = toolPart("author", "compress", "", { content: { summary: SUMMARY } })
        for (const part of [null, { ...good, type: "text" }, { ...good, state: null },
            { ...good, state: { ...good.state, status: "running" } },
            ...[undefined, [], {}, { content: null }, { content: { summary: 4 } }, { content: { summary: "small" } }]
                .map((value) => ({ ...good, state: { ...good.state, input: value } })),
            { ...good, tool: "extract-distill", state: { ...good.state, input: { targets: "bad" } } },
            { ...good, tool: "extract-distill", state: { ...good.state, input: { targets: [{ id: "ref", distillation: 4 }] } } }]) {
            assert.equal(withAppliedCallPlaceholders(part, entry, counting), null)
        }
        assert.equal(withAppliedCallPlaceholders(good, undefined, counting), null)
        // CP-ctx-088 C3: removing a 6-character summary and adding `applied_as` leaves this bare input
        // the same serialized length (32), which is not shorter.
        good.state.input.content.summary = "x".repeat(6)
        assert.equal(JSON.stringify(shownCompress(good.state.input)).length, JSON.stringify(good.state.input).length, "FIXTURE GUARD: equal")
        assert.equal(withAppliedCallPlaceholders(good, entry, counting), null, "equal serialized length is not shorter")
        const mixed: any = toolPart("distill-author", "extract-distill", "", { targets: [
            { id: "short", distillation: "short" }, { id: "long", distillation: DISTILLATION },
        ] })
        const mixedEntry = { distillRevisionCount: 2, distillProducts: ["short", DISTILLATION] }
        const mixedResult: any = withAppliedCallPlaceholders(mixed, mixedEntry, counting)
        assert.deepEqual(mixedResult.state.input.targets, [{ id: "short", distillation: "short" }, { id: "long", distillation: dp }])
        assert.equal(mixed.state.input.targets[1].distillation, DISTILLATION, "copy-on-write leaves stored input full")
    })

    // extract-distill (CP-ctx-083): the stub is 78 characters, so the confusable must be longer than
    // that and still not token-longer than the stub (96 repeated letters: 12 o200k tokens against 18).
    // compress (CP-ctx-088): removing a highly compressible summary saves fewer tokens than
    // `"applied_as":"b1"` adds, so whitespace or repeated punctuation is shorter but not token-smaller.
    const confusables = {
        // (A whitespace-only summary is refused at staging, so it cannot be applied.)
        "compress": [["spaced-letters", "x" + " ".repeat(90) + "x"], ["dashes", "-".repeat(40)]],
        "extract-distill": [["repeated-letter", "a".repeat(96)], ["spaces", "x" + " ".repeat(90) + "x"]],
    } as const
    for (const tool of ["compress", "extract-distill"] as const) {
        for (const [label, authored] of confusables[tool]) {
            it(`T-13 token gate keeps the character-shorter but token-larger input (${tool}, ${label})`, async () => {
                const f = fixture()
                if (tool === "compress") { await compress(f, authored); await execute(f) }
                else { await distill(f, [{ id: f.outputRef("bodyBB"), distillation: authored }]); await execute(f, true) }
                const call = tool === "compress" ? "compress-call" : "distill-call"
                const stored = input(f.raw, call)
                let hypothetical = structuredClone(stored)
                if (tool === "compress") hypothetical = shownCompress(stored)
                else hypothetical.targets[0].distillation = dp
                const counter = resolveStepOverflowCounter(f.state, f.config, f.raw)
                assert.ok(JSON.stringify(hypothetical).length < JSON.stringify(stored).length, "character pre-filter passes")
                assert.ok(counter.count(JSON.stringify(hypothetical)) >= counter.count(JSON.stringify(stored)), "confusable really is not token-shorter")
                assert.deepEqual(input(render(f, f.raw), call), stored, "whole-input token gate keeps stored text")
            })
        }
    }

    it("T-13 ordinary prose reduces whole-input tokens for both tools; failed counts retain the character fallback", async () => {
        const f = fixture(); await compress(f); await distill(f); await execute(f)
        // The containing compress subsumes the staged distillation; use a pure independently
        // corroborated ED part here so the size discriminator is not a subsumption test.
        const parts: any[] = [findTool(f.raw, "compress-call"), toolPart("prose-distill", "extract-distill", "", {
            targets: [{ id: "some-target", distillation: DISTILLATION }],
        })]
        const entry = { compressBlockId: 1, distillRevisionCount: 1, distillProducts: [DISTILLATION] }
        for (const part of parts) {
            const small = withAppliedCallPlaceholders(part, entry, counting)!
            assert.ok(small)
            assert.ok(counting.counter.count(JSON.stringify(small.state.input)) < counting.counter.count(JSON.stringify(part.state.input)))
            for (const fail of [() => { throw new Error("counter unavailable") }, () => NaN, () => -1]) {
                let degradations = 0
                const fallback = withAppliedCallPlaceholders(part, entry, {
                    counter: { ...counting.counter, count: fail }, onDegradation: () => { degradations++ },
                })!
                assert.deepEqual(fallback.state.input, small.state.input, "counter failure cannot revert an accepted marker")
                assert.equal(degradations, 1, "character fallback is explicitly degraded")
            }
        }
    })

    it("T-13 memoizes successful whole-input decisions per exact call, session and counter identity", () => {
        const part: any = toolPart("memo-call", "compress", "", { content: { summary: SUMMARY } })
        const entry = { compressBlockId: 1, distillRevisionCount: 0, distillProducts: [] }
        let counts = 0
        const counter = { ...counting.counter, count(value: string) { counts++; return counting.counter.count(value) } }
        const policy = { counter, scope: fixture().state.sessionId! }
        const key = appliedCallKey("memo-author", part.id, part.callID)
        assert.ok(withAppliedCallPlaceholders(part, entry, policy, undefined, key))
        assert.equal(counts, 2)
        assert.ok(withAppliedCallPlaceholders(structuredClone(part), entry, policy, undefined, key))
        assert.equal(counts, 2, "no repeated tokenization or serialized-text cache")
        withAppliedCallPlaceholders(part, entry, { ...policy, scope: policy.scope + "-other" }, undefined, key)
        assert.equal(counts, 4)
        withAppliedCallPlaceholders(part, entry, { ...policy, counter: { ...counter, kind: counter.kind + "-other" } }, undefined, key)
        assert.equal(counts, 6)
    })

    it("T-13 failed count is not memoized; a later successful count decides (C-B)", () => {
        const part: any = toolPart("retry-call", "compress", "", { content: { summary: " ".repeat(40) } })
        const entry = { compressBlockId: 1, distillRevisionCount: 0, distillProducts: [] }
        const hypothetical = shownCompress(part.state.input)
        assert.ok(JSON.stringify(hypothetical).length < JSON.stringify(part.state.input).length)
        assert.ok(counting.counter.count(JSON.stringify(hypothetical)) >= counting.counter.count(JSON.stringify(part.state.input)),
            "successful counting must reject this character-shorter confusable")
        let unavailable = true, counts = 0, degradations = 0
        const counter = { ...counting.counter, count(value: string) {
            counts++
            if (unavailable) throw new Error("temporarily unavailable")
            return counting.counter.count(value)
        } }
        const policy = { counter, scope: fixture().state.sessionId!, onDegradation: () => { degradations++ } }
        const key = appliedCallKey("retry-author", part.id, part.callID)
        assertShown(withAppliedCallPlaceholders(part, entry, policy, undefined, key)!.state.input as any, 1,
            "first failure uses the specified character fallback")
        assert.equal(counts, 1)
        assert.equal(degradations, 1)
        unavailable = false
        assert.equal(withAppliedCallPlaceholders(part, entry, policy, undefined, key), null,
            "same call and counter must retry, not reuse failed-count eligibility")
        assert.equal(counts, 3, "the later successful decision counted both complete inputs")
        assert.equal(withAppliedCallPlaceholders(part, entry, policy, undefined, key), null)
        assert.equal(counts, 3, "the successful rejection, unlike the failure, is memoized")
        assert.equal(degradations, 1)
    })

    it("T-13 whitespace-only extraction targets neither block corroboration nor gain a marker", async () => {
        const f = fixture()
        findTool(f.raw, "keepAA").state.output = "BEGIN preserved bytes END"
        const blank = " ".repeat(100)
        const targets = [{ id: f.outputRef("keepAA"), distillation: blank,
            extractions: [{ startString: "BEGIN", endString: "END" }] },
            { id: f.outputRef("bodyBB"), distillation: DISTILLATION }]
        await distill(f, targets); await execute(f, true)
        const shown = input(render(f, f.raw), "distill-call").targets
        assert.equal(shown[0].distillation, blank)
        assert.equal(shown[1].distillation, dp)
        assert.deepEqual(shown[0].extractions, targets[0].extractions)
    })

    it("T-14 agent product re-management keeps historical placeholder bytes (carry, replace, prune, re-distill)", async () => {
        for (const action of ["carry", "replace", "prune"]) {
            const f = fixture(); await compress(f); await execute(f)
            const first = render(f, f.raw)
            if (action === "prune") {
                f.ready(); await f.own("body-author")
                await createPruneTool(f.context).execute({ ids: ["b1"] }, f.callContext("body-author", "prune-call"))
            } else {
                f.ready(); await f.own("compress-author")
                const args = { topic: "successor", content: { startId: "b1", endId: "b1",
                    summary: action === "carry" ? `Retained evidence (b1)\n` : SUMMARY },
                    ...(action === "replace" ? { replace: ["b1"] } : {}) }
                const { createCompressTool } = await import("./kernel-tool-context")
                const result: any = await createCompressTool(f.context).execute(args, f.callContext("compress-author", "compress-second"))
                assert.ok(!result?.isError, JSON.stringify(result))
            }
            const result: any = await appendExecute(f, `successor-${action}`)
            assert.ok(!result?.isError, JSON.stringify(result))
            assert.equal(input(render(f, f.raw)).content.summary, input(first).content.summary, action)
        }
        for (const action of ["prune", "extract-distill"] as const) {
            const f = fixture(); await distill(f); await execute(f, true)
            if (action === "prune") await f.body(action, "bodyBB")
            else {
                f.raw.find((m) => m.info.id === "body-author")!.parts.push(toolPart("later-distill", "extract-distill", "") as any)
                await distill(f, [{ id: f.outputRef("bodyBB"), distillation: SUMMARY }], "later-distill")
            }
            await execute(f)
            assert.equal(input(render(f, f.raw), "distill-call").targets[0].distillation, dp, action)
        }
    })

    it("T-14 suppression restores the authored synthesis with a positive, de-duplicated charge", async () => {
        const f = fixture()
        f.state.contextAwareness.lastTokenCount = 150_000
        f.state.modelInputLimit = f.state.modelContextLimit = f.state.contextAwareness.usableCapacity = 1_000_000
        ;(f.raw.find((m) => m.info.id === "R1")!.parts[0] as any).text = SUMMARY.repeat(45)
        const summary = SUMMARY.repeat(40)
        await compress(f, summary); await execute(f)
        const normal = render(f, f.raw)
        const missingAnchor = f.raw.filter((m) => m.info.id !== "R1")
        const suppressed = render(f, missingAnchor)
        assert.equal(input(suppressed).content.summary, summary)
        assertShown(input(normal))
        const counter = resolveOverflowTokenCounter({ modelId: "gpt-5.5" })
        const charge = counter.count(JSON.stringify(input(f.raw))) - counter.count(JSON.stringify(input(normal)))
        assert.ok(charge > 0)
        const withCallCharge = f.state.overflowBoundEffects.suppressionCharge!
        f.config.tools.settings.appliedCallPlaceholders = false
        render(f, missingAnchor)
        const withoutCallCharge = f.state.overflowBoundEffects.suppressionCharge!
        assert.equal(withCallCharge - withoutCallCharge, charge, "isolate only the authoring-input restoration, not source growth")
        f.config.tools.settings.appliedCallPlaceholders = true
        render(f, f.raw)
        assertShown(input(render(f, f.raw)))
        assert.equal(f.state.overflowBoundEffects.suppressionCharge, 0)
    })

    it("T-15 /icm context prices presented staging input, not its stored full text", async () => {
        const f = fixture(); await compress(f); await execute(f)
        const on = analyzeTokens(f.state, f.raw)
        const off = analyzeTokens(f.state, f.raw, { appliedCallPlaceholders: false })
        assert.equal(on.categoriesUnavailable, null)
        assert.ok(on.tools < off.tools, `on=${on.tools} off=${off.tools}`)
    })

    it("T-16 prompt conditional renders both/each/neither and feature-off; production renderer supplies the flag", async () => {
        for (const [compress, distill, enabled, expected] of [
            [true, true, true, "summary or distillation"], [true, false, true, "summary"],
            [false, true, true, "distillation"], [false, false, true, null], [true, true, false, null],
        ] as const) {
            const f = fixture()
            f.config.tools.settings.appliedCallPlaceholders = enabled
            if (!enabled) {
                const root = mkdtempSync(join(tmpdir(), "cp077-config-"))
                try {
                    mkdirSync(join(root, ".opencode"))
                    writeFileSync(join(root, ".opencode", "icm.jsonc"),
                        JSON.stringify({ tools: { settings: { appliedCallPlaceholders: false } } }))
                    Object.assign(f.config, getConfig({ directory: root,
                        client: { tui: { showToast: async () => ({}) } } } as any))
                    assert.equal(f.config.tools.settings.appliedCallPlaceholders, false, "real loaded project override survives mergeTools")
                } finally { rmSync(root, { recursive: true, force: true }) }
            }
            f.config.hostPermissions = hostAgentPermissions({ agent: { test: { permission: {
                compress: compress ? "allow" : "deny", "extract-distill": distill ? "allow" : "deny",
            } } } })
            const flags = { prune: true, compress, distill, appliedCallPlaceholders: enabled }
            const prompt = renderSystemPrompt(flags)
            assert.equal(prompt.includes("Once applied, a "), expected !== null)
            if (expected) {
                // CP-ctx-090 C3 replaced this clause and Revision 8 reworded its compress half: the shipped renders are
                // CP090_R8_RENDERS where compress is offered, CP090_RENDERS' extract-distill-only render otherwise.
                const shipped = [...CP090_R8_RENDERS, CP090_RENDERS[2]]
                const sentence = shipped.find((render) => render.proposed.startsWith(` Once applied, a ${expected} you staged`))!.proposed.trim()
                assert.ok(prompt.includes(sentence), "exact shipped §6.2 sentence, including one-tool variants")
                assert.equal(prompt.split(sentence).length - 1, 1)
            }
            // R47: policy/flag assertions call the actual shared renderer, not v1 bootstrap.
            f.state.resolvedMode = "optimize"
            const output = renderIcmSystemPrompt(f.state, f.config)
            assert.equal((output ?? "").includes("Once applied, a "), expected !== null)
            if (!enabled) {
                await compressCallAndRenderOff(f)
            }
        }
    })

    it("T-16 source fence is the only base-prompt change, and its historical inverse rejects confusables", () => {
        const payload = (value: string) => value.replaceAll("\r\n", "\n").replace(/^<!--[^\n]*-->\n/, "")
        const base = payload(source("lib/prompts/system.md"))
        const current = payload(readFileSync(new URL("../lib/prompts/system.md", import.meta.url), "utf8"))
        const boundary = "`execute-management` applies the queue once, as a whole."
        assert.equal(base.split(boundary).length - 1, 1)
        assert.equal(beforeCp080(current), base.replace(boundary, boundary + CP077_INSERTION), "later CP-ctx-080 edits inverted exactly")
        assert.equal(beforeCp077(current), base)
        const confusable = CP077_INSERTION.replace("short placeholder", "brief placeholder")
        assert.notEqual(confusable, CP077_INSERTION)
        assert.equal(beforeCp077(CP077_INSERTION), "")
        assert.equal(beforeCp077(confusable), confusable, "historical normalization cannot hide a new unapproved sentence")
    })

    it("T-17 certified-closure and prune deltas are invariant to placeholder presentation", async () => {
        const f = fixture(); await compress(f); await execute(f)
        const effects: any = [{ callId: "compress-call", parentMessageId: "compress-author", disposition: "surviving-revision", parentBases: ["authored-retained"] }]
        const before = createCertifiedSiblingPresenter(f.state, f.raw)(effects)
        const expected = createCertifiedSiblingValuer(f.state, f.raw)(effects)
        const displayed = structuredClone(f.raw)
        applyAppliedCallPlaceholders(displayed, index(f), new Set(), appliedCallCountingFor(f.state,
            resolveStepOverflowCounter(f.state, f.config, f.raw)))
        const after = createCertifiedSiblingPresenter(f.state, displayed)(effects)
        const actual = createCertifiedSiblingValuer(f.state, displayed)(effects)
        assert.ok(before.length > 0, "nonvacuous closure")
        assert.ok(expected !== 0, "nonzero prune differential")
        assert.deepEqual(before.map((p) => [p.callId, p.wholePartRemoved]), after.map((p) => [p.callId, p.wholePartRemoved]))
        assert.equal(actual, expected)
    })

    it("T-18 guards refuse literal markers, including whitespace, and accept substantive quotations", async () => {
        const args = (summary: string) => ({ topic: "evidence", content: { startId: "msg0001", endId: "msg0002", summary } })
        // CP-ctx-082 C2: both marker kinds x both tools get that tool's one refusal, with nothing
        // staged, and neither refusal quotes a bracketed placeholder (no copyable example).
        // CP-ctx-083: the guard refuses the self-describing stubs ICM now shows AND the CP-ctx-077
        // forms they replaced, which agents can still hold in summaries or memory.
        assert.equal(cp, "[this text is a placeholder stub; this call's summary was applied as block b1]")
        assert.equal(dp, "[this text is a placeholder stub; the distillation was applied to this target]")
        for (const value of [cp, dp, `  ${cp}\n`, `\t${dp} `, OLD_CP, OLD_DP, `  ${OLD_CP}\n`, `\t${OLD_DP} `]) {
            assert.ok(isAppliedCallPlaceholder(value), value)
            assert.throws(() => validateCompressArgs(args(value)), (error: Error) => {
                assert.equal(error.message, COMPRESS_PLACEHOLDER_COPY_REFUSAL)
                assert.ok(!error.message.includes("["), error.message)
                return true
            })
            const f = fixture()
            const target = f.outputRef("bodyBB")
            // CP-ctx-087 C7: its only target refused, the call fails as an error.
            let result = ""
            await assert.rejects(distill(f, [{ id: target, distillation: value }]), (error: any) => {
                result = String(error?.message)
                return true
            })
            assert.ok(result.includes(`Failed: ${DISTILL_PLACEHOLDER_COPY_REFUSAL(target)}`), result)
            assert.ok(!result.includes("[this text") && !result.includes("[Applied"), result)
            assert.equal(f.state.stagedOps.length, 0)
        }
        // The final wording, pinned verbatim (CP-ctx-082 Revision 2 §3 C2; revised by CP-ctx-087 C12,
        // which keeps the opening sentences and states the field's function, not the display).
        assert.equal(COMPRESS_PLACEHOLDER_COPY_REFUSAL,
            "Compress failed: `content.summary` holds an applied-call placeholder. A placeholder marks an earlier call whose text was applied; it is not a synthesis. `content.summary` stages this call's synthesis of the range, and ICM assigns block IDs when the queue is applied. Write that synthesis in full, including on retries. This call staged nothing and did not change your queue.")
        assert.equal(DISTILL_PLACEHOLDER_COPY_REFUSAL("msg0003-abcdef"),
            "Target msg0003-abcdef not staged: its distillation holds an applied-call placeholder. A placeholder marks an earlier call whose text was applied; it is not a synthesis. `distillation` stages a synthesis of this target, or of what its extractions leave. Write that synthesis in full, including on retries.")
        for (const value of [`${cp} is a historical marker; actual evidence follows.`, `The agent applied as block b7 and retained the evidence. ${dp}`,
            `${OLD_CP} is a historical marker; actual evidence follows.`]) {
            assert.equal(isAppliedCallPlaceholder(value), false)
            assert.doesNotThrow(() => validateCompressArgs(args(value)))
            const f = fixture(); await distill(f, [{ id: f.outputRef("bodyBB"), distillation: value }])
            assert.equal(f.state.stagedOps.length, 1)
        }
    })

    it("T-18 partial extract-distill refusal visibly names only the failed target", async () => {
        const f = fixture()
        const rejected = f.outputRef("keepAA")
        const targets = [{ id: rejected, distillation: dp },
            { id: f.outputRef("bodyBB"), distillation: DISTILLATION }]
        const result = String(await distill(f, targets))
        assert.ok(result.includes(`Failed: ${DISTILL_PLACEHOLDER_COPY_REFUSAL(rejected)}`), result)
        assert.ok(result.includes(`Target ${rejected} not staged: `), result)
        assert.match(result, /Queued extract-distill for 1 target/)
        assert.doesNotMatch(result, /No changes applied\./)
        assert.doesNotMatch(result, /This call staged nothing/, "compress's C12b suffix stays compress's (CP-ctx-087)")
        assert.equal(f.state.stagedOps.length, 1, "the valid sibling really staged")
        await execute(f, true)
        assert.deepEqual(input(render(f, f.raw), "distill-call"), { targets }, "a partial call remains wholly verbatim")
    })

    it("T-19 provider input is still an object: stored keys in order, summary left out, `applied_as` last (CP-ctx-088)", async () => {
        const f = fixture(); await compress(f); await execute(f)
        const before = input(f.raw), after = input(render(f, f.raw))
        assert.equal(typeof after, "object")
        assert.deepEqual(Object.keys(after), [...Object.keys(before), "applied_as"])
        assert.deepEqual(Object.keys(after.content), Object.keys(before.content).filter((key) => key !== "summary"))
        for (const key of Object.keys(after.content)) assert.equal(after.content[key], before.content[key])
        assert.equal(typeof after.applied_as, "string")
        assertShown(JSON.parse(JSON.stringify(after)))
    })

    it("T-21 input restoration de-duplicates, excludes whole messages, and degrades failed counter terms safely", async () => {
        const f = fixture(); await distill(f); await execute(f, true)
        f.raw = f.raw.filter((m) => m.info.id !== "prior-execute")
        const actual = index(f)
        const all = deriveAppliedCallIndex(f.state.outputAuthority, f.state.manage.regionRevisions, () => true)
        const author = f.raw.find((m) => m.info.id === "body-author")!
        const policy = appliedCallCountingFor(f.state, resolveStepOverflowCounter(f.state, f.config, f.raw))
        const pairs = [...appliedCallInputRestorations([...f.raw, author], actual, all, new Set(), policy)]
        assert.equal(pairs.length, 1, "same call presented twice is charged only once")
        assert.equal([...appliedCallInputRestorations(f.raw, actual, all, new Set([author.info.id]), policy)].length, 0)
        assert.equal([...appliedCallInputRestorations(f.raw.filter((m) => m !== author), actual, all, new Set(), policy)].length, 0)
        const counter = resolveOverflowTokenCounter({ modelId: "gpt-5.5" })
        const delta = counter.count(pairs[0].full) - counter.count(pairs[0].placeholdered)
        const cutoff = { messageId: "execute-author", partId: "p-execute-call" }
        const without = computeJournalReconciliation({ state: f.state, messages: f.raw, counter, cutoff,
            appliedCallPlaceholders: false }).compressionUndoGrowth
        for (const failed of [pairs[0].full, pairs[0].placeholdered]) {
            const broken = { ...counter, count(value: string) {
                if (value === failed) throw new Error("deliberate counter fault")
                return counter.count(value)
            } }
            const result = computeJournalReconciliation({ state: f.state, messages: f.raw, counter: broken, cutoff })
            assert.ok(result.compressionUndoGrowth - without >= delta, "failed positive falls back; failed subtraction earns zero credit")
        }
    })

    it("config validation/default and debug index-change cadence", async () => {
        assert.equal(defaultConfig.tools.settings.appliedCallPlaceholders, true)
        assert.ok(validateConfigTypes({ tools: { settings: { appliedCallPlaceholders: "no" } } }).some((e) => e.key.endsWith("appliedCallPlaceholders")))
        assert.deepEqual(validateConfigTypes({ tools: { settings: { appliedCallPlaceholders: false } } }), [])
        const f = fixture(); render(f, f.raw)
        assert.equal(f.events.filter((e) => e.message === "Applied-call placeholders").length, 0)
        await compress(f); await execute(f); render(f, f.raw); render(f, f.raw)
        const lines = f.events.filter((e) => e.message === "Applied-call placeholders")
        assert.equal(lines.length, 1)
        assert.deepEqual(lines[0].fields, { calls: 1, fields: 1, charsReplaced: SUMMARY.length })
    })

    // T-16 (valuation clones render the placeholder but stay silent) retired with its subject, v1's
    // design-C valuation render (`renderProjectionValuationViews`, removed from the 3.x line). Every
    // v2 valuation render passes `appliedCallPlaceholders: false` (host/v2 application-accounting,
    // cold-selection, withholding, policy-view), so none can emit the line. The authoritative
    // emission cadence stays asserted by 'config validation/default and debug index-change cadence'
    // above, and native placeholders by host-v2-applied-calls.

    it("T-23 real async-region staging and execute produce an attributed placeholder", async () => {
        const f = fixture()
        const child = "ses_child00000000000000000000000000"
        const start: any = toolPart("region-start", "task",
            `<task id="${child}" state="running">\n<summary>Async task started</summary>\n` +
            `<task_status>\nThe task is running asynchronously. Follow the Async Task Protocol.\n</task_status>\n</task>`)
        start.state.metadata = { background: true, sessionId: child, jobId: child, parentSessionId: f.state.sessionId }
        f.raw.find((m) => m.info.id === "R1")!.parts.push(start)
        const callback = message("region-callback", 3, [{ ...text("prt_region_callback",
            callbackEnvelopePrefix(child, "completed") + "RAW REGION EVIDENCE ".repeat(100) + callbackEnvelopeSuffix("completed")), synthetic: true }], "user")
        Object.assign(callback.info, { sessionID: f.state.sessionId })
        f.raw.splice(3, 0, callback)
        f.state.messageRefs.byRef.set("msg9000", callback.info.id)
        f.state.messageRefs.byRawId.set(callback.info.id, "msg9000")
        assert.equal(classifyAsyncCallbacks(f.raw).get(callback.info.id)?.kind, "classified")
        const ref = "msg9000-task_result"
        const result = String(await distill(f, [{ id: ref, distillation: DISTILLATION }]))
        assert.match(result, /Queued extract-distill for 1 target/)
        assert.equal(input(render(f, f.raw), "distill-call").targets[0].distillation, DISTILLATION, "staging is not application")
        await execute(f, true)
        const revisions = Object.values(f.state.manage.regionRevisions).flat()
        assert.equal(revisions.length, 1)
        assert.equal(revisions[0].source, "extract-distill")
        assert.equal(revisions[0].authoredKey?.partId, "p-distill-call")
        const shown = render(f, f.raw)
        assert.deepEqual(input(shown, "distill-call"), { targets: [{ id: ref, distillation: dp }] })
        assert.ok((shown.find((m) => m.info.id === callback.info.id)!.parts[0] as any).text.includes(DISTILLATION))
    })
})

async function compressCallAndRenderOff(f: ReturnType<typeof fixture>) {
    await compress(f); await execute(f)
    // The off-policy property belongs to applyManagement, which render() invokes directly.
    // Core's composed presentation is separately witnessed in host-v2-applied-calls.
    assert.equal(input(render(f, f.raw)).content.summary, SUMMARY)
}

describe("CP-ctx-083 — history applied before the change presents the self-describing stub", () => {
    /** The presenter this branch replaced, run from Git with its imports bound to this tree. */
    // LINE-SPECIFIC: this line's base, agent/icm3-v2 29f09c53 (v1 uses ba8c8686).
    const BEFORE = "29f09c53"
    async function presenterBefore() {
        const file = resolve(import.meta.dirname, "../lib/messages/active-representation.ts")
        const compiled = ts.transpile(source("lib/messages/active-representation.ts", BEFORE), { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext })
            .replace(/from "(\.[^"]+)"/g, (_, spec) => `from "${pathToFileURL(resolve(dirname(file), spec + ".ts")).href}"`)
        return import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`)
    }
    for (const kind of ["compress", "extract-distill"] as const) {
        it(`T-24 ${kind}: same records and storage; before the change CP-077's form, after a restart the new stub`, async () => {
            const f = fixture()
            if (kind === "compress") { await compress(f); await execute(f) } else { await distill(f); await execute(f, true) }
            const call = kind === "compress" ? "compress-call" : "distill-call"
            const shown = (messages: any[]) => kind === "compress"
                ? input(messages, call).content.summary : input(messages, call).targets[0].distillation
            const stored = structuredClone(f.raw)
            // Before: the pre-change presenter over these application records showed CP-077's form.
            const before = await presenterBefore()
            const old = structuredClone(f.raw)
            assert.equal(before.applyAppliedCallPlaceholders(old, index(f), new Set(), counting).calls, 1, "FIXTURE GUARD: the call qualified")
            assert.equal(shown(old), kind === "compress" ? OLD_CP : OLD_DP)
            // Saved state holds no stub text in either form: presentation is derived, never stored.
            await saveSessionState(f.state, f.logger, f.raw)
            const envelope = JSON.stringify(snapshotPersistedSessionState(f.state))
            for (const marker of ["Applied as block", "Applied to this target", "placeholder stub"]) {
                assert.ok(!envelope.includes(marker), marker)
            }
            // After a restart into this build, from the same saved records: the current form
            // (CP-ctx-083's stub for extract-distill; CP-ctx-088's `applied_as` for compress).
            const restored = await cold(f)
            assert.notEqual(restored.state, f.state)
            if (kind === "compress") assertShown(input(render(restored, f.raw), call))
            else assert.equal(shown(render(restored, f.raw)), dp)
            assert.ok(isAppliedCallPlaceholder(shown(old)))
            if (kind !== "compress") assert.ok(isAppliedCallPlaceholder(shown(render(restored, f.raw))))
            assert.deepEqual(f.raw, stored, "stored inputs are unchanged")
        })
    }
})

describe("CP-ctx-088 — an applied compress call shows `applied_as`, not text in `content.summary`", () => {
    /** CP-ctx-083's presenter at this cut's base, run from Git with its imports bound to this tree. */
    const BASE = "ea8b9415"
    async function presenterAtBase() {
        const file = resolve(import.meta.dirname, "../lib/messages/active-representation.ts")
        const compiled = ts.transpile(source("lib/messages/active-representation.ts", BASE), { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext })
            .replace(/from "(\.[^"]+)"/g, (_, spec) => `from "${pathToFileURL(resolve(dirname(file), spec + ".ts")).href}"`)
        return import(`data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`)
    }
    const entry = { compressBlockId: 7, distillRevisionCount: 0, distillProducts: [] }
    const raw = (input: object) => toolPart("c088", "compress", "", input) as any

    it("T-1 other keys verbatim and in order; a raw `applied_as` is removed first; the real block is last", () => {
        const stored = { applied_as: "b99", topic: "t", content: { startId: "msg0001", endId: "msg0009", summary: SUMMARY },
            preserve: ["msg0003"], replace: ["b2"] }
        const shown = withAppliedCallPlaceholders(raw(stored), entry, counting)!.state.input as any
        assert.equal(JSON.stringify(shown),
            JSON.stringify({ topic: "t", content: { startId: "msg0001", endId: "msg0009" }, preserve: ["msg0003"], replace: ["b2"], applied_as: "b7" }))
        assert.equal(stored.applied_as, "b99", "copy-on-write leaves the stored input untouched")
        assert.equal(stored.content.summary, SUMMARY)
        // A content object with an extra key keeps it, in order, around the removed summary; a raw `applied_as`
        // first in the input loses its slot to the real block, last (code review S1: whole bytes, not a field).
        const extra = { applied_as: "b99", topic: "t", content: { startId: "msg0001", note: "kept", summary: SUMMARY, endId: "msg0009" } }
        assert.equal(JSON.stringify(withAppliedCallPlaceholders(raw(extra), entry, counting)!.state.input),
            JSON.stringify({ topic: "t", content: { startId: "msg0001", note: "kept", endId: "msg0009" }, applied_as: "b7" }))
        assert.equal(JSON.stringify(extra.content), JSON.stringify({ startId: "msg0001", note: "kept", summary: SUMMARY, endId: "msg0009" }))
    })

    it("T-1 an extract-distill call in the same history keeps CP-ctx-083's stub; the record line keeps its fields", () => {
        // Synthetic history: in this fixture a containing compress subsumes the distillation.
        const c = raw({ topic: "t", content: { startId: "msg0001", endId: "msg0002", summary: SUMMARY } })
        const d = toolPart("d088", "extract-distill", "", { targets: [{ id: "x", distillation: DISTILLATION }] }) as any
        const messages: any[] = [{ info: { id: "m1" }, parts: [c, d] }]
        const idx = new Map<string, AppliedCallEntry>([[appliedCallKey("m1", c.id, c.callID), entry],
            [appliedCallKey("m1", d.id, d.callID), { distillRevisionCount: 1, distillProducts: [DISTILLATION] }]])
        const totals = applyAppliedCallPlaceholders(messages, idx, new Set(), counting)
        assert.deepEqual(totals, { calls: 2, fields: 2, charsReplaced: SUMMARY.length + DISTILLATION.length })
        assertShown(messages[0].parts[0].state.input, 7)
        assert.equal(messages[0].parts[1].state.input.targets[0].distillation, dp)
    })

    it("T-1b extract-distill presentation is byte-identical to the base presenter, including counter failure", async () => {
        const base = await presenterAtBase()
        const long = toolPart("ed", "extract-distill", "", { targets: [{ id: "a", distillation: DISTILLATION },
            { id: "b", distillation: "x".repeat(dp.length) }, { id: "c", distillation: "short" }] }) as any
        const edEntry = { distillRevisionCount: 3, distillProducts: [DISTILLATION, "x".repeat(dp.length), "short"] }
        const failing = { counter: { ...counting.counter, count: () => { throw new Error("down") } } }
        for (const policy of [counting, failing]) {
            const now = withAppliedCallPlaceholders(long, edEntry, policy)
            const then = base.withAppliedCallPlaceholders(long, edEntry, policy)
            assert.equal(JSON.stringify(now), JSON.stringify(then))
        }
        assert.equal((withAppliedCallPlaceholders(long, edEntry, counting)!.state.input as any).targets[1].distillation,
            "x".repeat(dp.length), "equal-length distillation stays")
    })

    it("T-3 both currencies: only a call shorter serialized AND smaller under a working counter is replaced", () => {
        // Prose: both fall.
        assertShown(withAppliedCallPlaceholders(raw({ topic: "t", content: { startId: "msg0001", endId: "msg0002", summary: SUMMARY } }), entry, counting)!.state.input as any, 7)
        // Token-dense short summaries: fewer o200k tokens, but not shorter serialized (79 -> 81 and 81 -> 81).
        for (const summary of ["\uA66E\uA66E\uA66E", "\u2E80\u2E81\u2E82\u2E83\u2E84"]) {
            const stored = { topic: "t", content: { startId: "msg0001", endId: "msg0002", summary } }
            const hypothetical = shownCompress(stored, 7)
            assert.ok(JSON.stringify(hypothetical).length >= JSON.stringify(stored).length, "FIXTURE GUARD: not shorter")
            assert.ok(counting.counter.count(JSON.stringify(hypothetical)) < counting.counter.count(JSON.stringify(stored)), "FIXTURE GUARD: fewer tokens")
            assert.equal(withAppliedCallPlaceholders(raw(stored), entry, counting), null, "a token-only shrink stays raw")
            let degraded = 0
            assert.equal(withAppliedCallPlaceholders(raw(stored), entry, { counter: { ...counting.counter, count: () => { throw new Error("down") } },
                onDegradation: () => { degraded++ } }), null, "a counter failure cannot admit what the length test refuses")
            assert.equal(degraded, 0, "the counter is not consulted when the length test already refuses")
        }
        // Counter failures of every kind degrade to the length decision.
        for (const fail of [() => { throw new Error("x") }, () => NaN, () => -1, () => 1.5, () => Number.MAX_SAFE_INTEGER + 2]) {
            let degraded = 0
            const shown = withAppliedCallPlaceholders(raw({ topic: "t", content: { startId: "msg0001", endId: "msg0002", summary: SUMMARY } }), entry,
                { counter: { ...counting.counter, count: fail }, onDegradation: () => { degraded++ } })
            assertShown(shown!.state.input as any, 7)
            assert.equal(degraded, 1)
        }
    })

    it("T-24 history shown under CP-ctx-083 at the base takes the `applied_as` form after a restart", async () => {
        const f = fixture(); await compress(f); await execute(f)
        const stored = structuredClone(f.raw)
        const base = await presenterAtBase()
        const old = structuredClone(f.raw)
        assert.equal(base.applyAppliedCallPlaceholders(old, index(f), new Set(), counting).calls, 1, "FIXTURE GUARD: the call qualified")
        assert.equal(input(old).content.summary, cp)
        const restored = await cold(f)
        assertShown(input(render(restored, f.raw)))
        assert.deepEqual(f.raw, stored, "stored inputs are unchanged")
    })
})
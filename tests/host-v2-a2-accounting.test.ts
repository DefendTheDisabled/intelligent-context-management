import assert from "node:assert/strict"
import { test } from "node:test"
import { execFileSync } from "node:child_process"
import { hostRepo } from "./local-checkouts"
import { runInNewContext } from "node:vm"
import ts from "typescript"
import { SESSION, decodeRow } from "../.c0/packages/core/test/acf/context/suite"
import { defaultConfig } from "../lib/config"
import { mapRow } from "../lib/host/v2/evidence"
import { floorNeed } from "../lib/host/v2/floor"
import type { PreRenderFacts } from "../lib/host/v2/owner-contract"
import { cloneStateForValuation } from "../lib/tools/projection-queue-valuation"
import { armPostManagementBaseline } from "../lib/state/post-management-baseline"
import { activeOrdinaryCounter } from "../lib/state/ordinary-accounting"
import { handleInitManagement } from "./kernel-tool-context"
import { evaluateExitCondition } from "../lib/state/phase-transitions"
import { setup, canonical, id, logger, request, native, usage } from "./instruments/icm3-accounting-fixture"
import { pinnedV1, V1_PIN } from "./instruments/icm3-pinned-v1"

/** Only the two approved future-presentation stand-ins differ from the pinned kernel. */
const actualBytes = (projection: any): number => projection.projected -
    projection.components.messageIdTags - projection.components.futureIcmInjection

test("A2 R58 non-null policy and transport agree on the same real R-tool/suffix request", async (t) => {
    const f = await setup(), output = "newly generated anchor output ".repeat(400)
    const rawR = f.fake.drive.snapshot().rows.find((entry) => entry.message.id === id("reading"))!.message as any
    rawR.content.push({ type: "tool", id: "call_r58", name: "read", time: { created: 200, completed: 201 },
        state: { status: "completed", input: { path: "r58.txt" }, content: [{ type: "text", text: output }] } })
    ;(f.r.content as any[]).push({ type: "tool-call", id: "call_r58", name: "read", input: { path: "r58.txt" } })
    const result = canonical("tool", undefined, [{ type: "tool-result", id: "call_r58", name: "read",
        result: { type: "text", value: output } }])
    const tail = canonical("user", id("r58_tail"), [{ type: "text", text: "unsourced hook addition after R" }])
    const sources = new Map(f.sources)
    sources.set(result, { row: id("reading"), item: 1 })
    await f.accounting.preRender(f.f)
    const same = request([f.a, f.b, f.r, result, tail])
    const policy = await f.accounting.policyFigure(SESSION, same)
    const transport = await f.accounting.project({ ...f.f, assistantMessageID: id("r58_next"), attempt: 0,
        request: same, sources })
    assert.ok(policy !== null && policy > 10_000, "positive unmeasured R tools, not the null-path control")
    assert.equal(transport.figure, policy)
    const frame = f.accounting.getFrame(SESSION)!, v1 = await pinnedV1()
    const reference = v1.createSessionState(), mappedR = mapRow(SESSION, rawR)!
    const finish = mappedR.parts.find((part) => part.type === "step-finish")
    assert.ok(finish, "the actual native R supplies v1's finish binding")
    reference.modelContextLimit = reference.modelInputLimit = 200_000
    reference.contextAwareness.lastTokenCount = 10_000
    reference.contextAwareness.lastTokenCountProvenance = "measured"
    reference.overflowBoundEffects.reading = { messageId: id("reading"), timeCreated: 200, stepFinishPartId: finish.id }
    // CP-ctx-094 C-1 is an intended difference from v1: v1 charges the reading row's own call inputs as growth a
    // second time, although the reading counted them as the output that generated the calls. The pinned kernel is
    // therefore compared over the same view with those inputs (and only those) taken out; every other term is v1's.
    const readingRow = frame.view.messages.find((message) => message.info.id === id("reading"))
    assert.ok(readingRow?.parts.some((part: any) => part.type === "tool" && part.callID === "call_r58"), "the R tool is on the reading row")
    const corrected = frame.view.messages.map((message) => message !== readingRow ? message : { ...message,
        parts: message.parts.map((part: any) => part.type === "tool" ? { ...part, state: { ...part.state, input: undefined } } : part) })
    const projected = v1.projectOverflow(reference, f.config, corrected, new Set(), frame.counter, { offCharge: 0 })
    const uncorrected = v1.projectOverflow(reference, f.config, frame.view.messages, new Set(), frame.counter, { offCharge: 0 })
    assert.ok(projected && uncorrected)
    assert.equal(transport.figure, actualBytes(projected))
    assert.ok(actualBytes(uncorrected) > transport.figure, "v1 itself charges the reading row's call input again")
    t.diagnostic(`pinned ${V1_PIN}: policy=${policy}, transport=${transport.figure}, actual-byte v1=${actualBytes(projected)}, uncorrected v1=${actualBytes(uncorrected)}`)
})

test("A2 R55 inverted timestamps retain stored-position ordinary HOLD growth", async (t) => {
    const v1 = await pinnedV1(["lib/hooks.ts"])
    const answers: { created: number; portOrdinary: number; v1Ordinary: number; portProjection: number; v1Projection: number }[] = []
    for (const created of [300, 100]) {
        const f = await setup({ model: { providerID: "anthropic", id: "claude-opus-5" } })
        await f.project([f.a, f.b, f.r])
        armPostManagementBaseline(f.slot.policy!, f.accounting.getFrame(SESSION)!.view.messages, 4_000, 0)
        const facts: PreRenderFacts = { ...f.f, model: { providerID: "openai", id: "gpt-5.6" } as PreRenderFacts["model"], apiModelID: "gpt-5.6" }
        await f.accounting.preRender(facts)
        const reference = cloneStateForValuation(f.slot.policy!)
        const rawTail = decodeRow({ id: id("time_tail"), type: "user", text: "new held growth", time: { created } })
        f.fake.drive.append({ seq: f.fake.drive.snapshot().clock + 1, message: rawTail })
        const tail = canonical("user", id("time_tail"), [{ type: "text", text: "new held growth" }])
        const projected = await f.project([f.a, f.b, f.r, tail], f.sources, facts)
        const frame = f.accounting.getFrame(SESSION)!
        // Pinned sync receives v1's real SDK/finish shape, not the port's new selected-reading option.
        const messages = f.fake.drive.snapshot().rows.flatMap((entry) => {
            const mapped = mapRow(SESSION, entry.message)
            return mapped ? [mapped] : []
        })
        const mappedR = messages.find((message) => message.info.id === id("reading"))!
        assert.ok(mappedR.parts.some((part) => part.type === "step-finish"))
        v1.updateContextUsage(reference, f.config, logger, messages, new Set(), false)
        const expected = v1.projectOverflow(reference, f.config, messages, new Set(), frame.counter, { offCharge: 0 })
        assert.ok(expected)
        const portOrdinary = f.slot.policy!.contextAwareness.lastTokenCount!, v1Ordinary = reference.contextAwareness.lastTokenCount!
        const growth = activeOrdinaryCounter(f.slot.policy!).countBatch(["new held growth"]) + 4
        assert.equal(portOrdinary, 4_000 + growth, "stored-after-R text is unmeasured regardless of its timestamp")
        if (created > 200) {
            assert.equal(v1Ordinary, portOrdinary, "ordinary increasing-time parity control")
            assert.equal(actualBytes(expected), projected.figure)
        } else {
            assert.equal(v1Ordinary, 4_000, "pinned ordinary/HOLD timestamp rule omits the inverted row")
            assert.ok(portOrdinary > v1Ordinary)
        }
        answers.push({ created, portOrdinary, v1Ordinary, portProjection: projected.figure, v1Projection: actualBytes(expected) })
    }
    t.diagnostic(`R55 approved accuracy improvement, not provider-token measurement: ${JSON.stringify(answers)}`)
})

const CORE = "9e0d19783d"
const CORE_REPO = () => hostRepo()
const CORE_PATH = "packages/core/src/session/model-request.ts"
function sourceOutputLimit(source: string): (limit: { context: number; output: number }, input?: { measured: number; estimated: number }, headroom?: number) => number {
    const names = ["OUTPUT_TOKEN_FALLBACK", "OUTPUT_TOKEN_MAX", "ESTIMATE_ERROR", "WINDOW_HEADROOM", "OUTPUT_TOKEN_MIN", "outputLimit"]
    const wanted = new Set(names), file = ts.createSourceFile(CORE_PATH, source, ts.ScriptTarget.ES2022, true)
    const selected = file.statements.filter((statement): statement is ts.VariableStatement => ts.isVariableStatement(statement) &&
        statement.declarationList.declarations.some((declaration) => ts.isIdentifier(declaration.name) && wanted.has(declaration.name.text)))
    assert.deepEqual(selected.flatMap((statement) => statement.declarationList.declarations.map((declaration) => declaration.name.getText(file))).sort(),
        [...names].sort(), "Core output-fit source selection")
    const code = ts.transpileModule(selected.map((statement) => statement.getText(file)).join("\n"), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText
    const exports: Record<string, any> = {}
    runInNewContext(code, { exports }, { timeout: 1_000 })
    assert.equal(typeof exports.outputLimit, "function")
    return exports.outputLimit
}

test("A2 late recovery near the window conforms to actual Core 1% output fitting", (t) => {
    // Read-only source extraction, not an OpenCode host/provider launch.
    const source = execFileSync("git", ["show", `${CORE}:${CORE_PATH}`], { cwd: CORE_REPO(), encoding: "utf8", maxBuffer: 4 * 1024 * 1024 })
    const fit = sourceOutputLimit(source)
    assert.match(source, /outputLimit\(model\.limit, input\.inputTokens, kind === "primary" \? WINDOW_HEADROOM : 0\)/,
        "the source's primary call, not only the pure function, selects the 1% reserve")
    assert.throws(() => sourceOutputLimit(source.replace("export const outputLimit =", "export const outputLimitLookalike =")), /Core output-fit source selection/)
    const config = structuredClone(defaultConfig)
    const need = floorNeed({ sessionID: SESSION, revision: 0, tailSeq: 1, projected: 210_000, target: 210_000,
        mode: "late", rejected: new Error("supplied Core overflow fact"), counts: { input: 210_000, limit: 200_000, unit: "tokens" } }, config, 200_000)
    assert.equal(need, 26_000)
    const recovered = 210_000 - need!, limit = { context: 200_000, output: 16_000 }, input = { measured: recovered, estimated: 1_000 }
    const output = fit(limit, input, 0.01)
    assert.equal(output, 12_850)
    assert.equal(recovered + Math.ceil(input.estimated * 1.15) + output, 198_000)
    assert.equal(fit(limit, input, 0), 14_850, "confusable compaction/no-headroom case is numerically different")
    t.diagnostic(`Core ${CORE}:${CORE_PATH}; consistent-unit fixture only, not native retry, arbitrary calibration or hook-override proof`)
})

test("A2 C18 port quantity collapse cannot close management; genuine closers and transport protection remain", async (t) => {
    const f = await setup({ tokens: usage(899_999) }), state = f.slot.policy!
    f.config.contextAwareness.mode = "optimize"
    f.config.contextAwareness.thresholds = { advisory: 0, managementPhase: 90, critical: 0 }
    state.resolvedMode = "optimize"
    const large: PreRenderFacts = { ...f.f, capacity: { ...f.f.capacity, context: 1_000_000, input: 1_000_000, ceiling: 1_000_000 } }
    await f.accounting.preRender(large)
    const initial = await f.project([f.a, f.b, f.r], f.sources, large)
    assert.equal(initial.figure, 900_000)
    // C5 owns activation/delivery. Supply its established-history precondition,
    // as the retained CP073 fixture does; init-management itself is not activation.
    state.contextAwareness.activated = true
    const entered = await handleInitManagement({ state, config: f.config, logger, client: {}, sessionId: SESSION,
        messages: f.accounting.getFrame(SESSION)!.view.messages })
    assert.equal(entered.success, true, JSON.stringify(entered))
    assert.equal(state.contextAwareness.managementPhaseActive, true)
    assert.equal(Object.hasOwn(state, "managementEntryTokenCount"), false)

    f.fake.drive.append(native(f.fake.drive.snapshot().clock + 1, "c18_small", [{ type: "text", text: "small answer" }], { tokens: usage() }))
    await f.fake.drive.prepared({ sessionID: SESSION, assistantMessageID: id("c18_small"), attempt: 0,
        revision: large.revision, boundary: large.model, request: request([f.a, f.b, f.r]) })
    f.fake.drive.reading({ assistantMessageID: id("c18_small"), tokens: usage() })
    const reading = (await f.fake.domain.readings(SESSION, {})).find((entry) => entry.assistantMessageID === id("c18_small"))!
    const small = canonical("assistant", id("c18_small"), [{ type: "text", text: "small answer" }])
    const sources = new Map(f.sources); sources.set(small, { row: id("c18_small") })
    const next: PreRenderFacts = { ...large, reading }
    await f.accounting.preRender(next)
    const reduced = await f.project([f.a, f.b, f.r, small], sources, next)
    assert.equal(reduced.figure, 10_000)
    assert.equal(state.contextAwareness.lastTokenCount, 10_000)
    assert.equal(state.executeCompletedPendingExit, false, "a numeric collapse is not an execute completion")
    const phaseInput = {
        compact: false, noticeEvidence: true, capacityHeld: false,
        thresholdPct: reduced.figure / next.capacity.ceiling * 100, managementPhaseThreshold: 90,
        turnBoundaryExit: state.turnBoundaryExit, turnBoundaryGeneration: state.turnBoundaryGeneration,
        turnBoundaryVoluntary: state.turnBoundaryVoluntary, managementActivityGeneration: state.managementActivityGeneration,
        lastStepHadManagementTool: false, lastManagementSucceeded: false, stepsSinceManagement: 0,
        sunsetTurns: f.config.contextAwareness.sunsetSteps, cliManagementOccurred: false,
        executeCompleted: state.executeCompletedPendingExit, stagedOpsEmpty: state.stagedOps.length === 0,
    }
    assert.equal(evaluateExitCondition(phaseInput).shouldExit, false, "CP073 removed the quantity-ratio closer")
    assert.equal(evaluateExitCondition({ ...phaseInput, turnBoundaryExit: true,
        turnBoundaryGeneration: state.managementActivityGeneration, turnBoundaryVoluntary: true }).exitTier, 2)
    assert.equal(evaluateExitCondition({ ...phaseInput, stepsSinceManagement: phaseInput.sunsetTurns - 1 }).exitTier, 3)
    const tight = { ...next, capacity: { ...next.capacity, input: 10_000, ceiling: 8_000 } }
    await f.accounting.preRender(tight)
    assert.equal((await f.project([f.a, f.b, f.r, small], sources, tight)).overTrigger, true,
        "retiring the over-management ratio did not retire the independent transport floor")
    t.diagnostic("Real v2 accounting/Core readings and init handler feed retained phase evaluation; notice evidence/closers are consumer fixtures, not M2b delivery or a native run")
})

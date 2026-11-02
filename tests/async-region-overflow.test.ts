/**
 * CP-040 §4.7 (DR-7, lane B7b) — ROUTING. Async callback regions reach overflow withholding.
 *
 * WHAT THIS FILE IS FOR. B7a landed the machinery — the withholding state, the real view, the R3
 * notice builder — but deliberately did NOT open the routing, on the ground that a half-routed
 * overflow path is worse than the open gap. Nothing populated the state, so async callback bytes
 * counted toward the input-limit projection with no recovery tier available to them (DR-7's live
 * gap). This file is the evidence that the routing is whole: candidacy, selection, application,
 * reapply/clear, the agent-facing directive, persistence, fork, and body-tool parity.
 *
 * EVERY NEGATIVE RENDERS BOTH WAYS (Do-No-Harm 26). An assertion that a region was NOT withheld
 * cannot distinguish "this gate rejected it" from "the region walk never ran", so each skip test
 * renders the same scene with and without its disqualifying condition, in the same test.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

import { createSessionState as createRawSessionState } from "../lib/state/state.js"
import { seedCurrentOutputRepresentation } from "./output-authority-fixtures.js"
import {
    buildOverflowDirectiveText,
    buildOverflowRegionReplacementNotice,
    enterOverflowPhase,
} from "../lib/messages/overflow-protection.js"
import * as overflowApi from "../lib/messages/overflow-protection.js"
import {
    asyncRegionKey,
    asyncRegionTargetFor,
    callbackEnvelopePrefix,
    callbackEnvelopeSuffix,
    classifyAsyncCallbacks,
} from "../lib/messages/async-task-return.js"
import { applyManagement, REMOVED_TOOL_OUTPUT_REPLACEMENT } from "../lib/messages/apply-management.js"
import { buildAsyncRegionContext, materializeRegionRef } from "../lib/messages/target-classification.js"
import { classifyAsyncRegionOperation } from "../lib/messages/async-task-return.js"
import { snapshotPersistedSessionState, PERSISTED_VERSION } from "../lib/state/persistence.js"
import { validatePersistedV4 } from "../lib/state/migration.js"
import { decodeCandidateV7 } from "../lib/state/output-authority-transaction-candidate.js"
import { overflowSelectionFixture } from "./overflow-selection-fixture"
import { nativeRegionFloor } from "./native-region-floor-fixture"
import { readPolicyView } from "../lib/host/v2/policy-view.js"

// R47 removes the v1 request writer, not the independent validator/body kernels.
// Namespace lookup defers the unresolved producer to its actual call sites. There
// is deliberately no shim/fallback; its cases still fail, never pass or skip on
// absence. Native callback floor metadata is separately covered by the completed
// services guard, not claimed as a substitute for all the predicates below.
const applyOverflowProtection = overflowApi.applyOverflowProtection

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURE = JSON.parse(
    readFileSync(join(HERE, "fixtures", "opencode-task-return-envelopes.json"), "utf8"),
)
const CHILD: string = FIXTURE.childSessionId
const SESSION = "ses_overflow_region"

const startedBytes = (): string => {
    const found = FIXTURE.cases.find((c: any) => c.name === "running.started")
    assert.ok(found, 'fixture case "running.started" is missing — regenerate the capture')
    return found.text
}

const noopLogger: any = { info() {}, debug() {}, warn() {}, error() {}, forSession() { return noopLogger } }

let seq = 0
const nextPartId = () => `prt_b7b${String(++seq).padStart(20, "0")}`

const PROMPT_FIELDS = {
    agent: "build",
    model: { providerID: "anthropic", modelID: "claude-opus-5" },
}

function makeConfig(over: any = {}): any {
    const { compactionAuto, ...contextAwarenessOverrides } = over
    return {
        contextAwareness: {
            enabled: true,
            mode: "optimize",
            thresholds: { advisory: 0, managementPhase: 90, critical: 96 },
            accumulationInterval: { cyclic: 0, optimize: 150_000 },
            assessmentStepLimit: 6,
            promotion: { enabled: true },
            reset: { enabled: true, cyclicTriggerCount: 4 },
            overflowProtection: {
                enabled: true,
                safetyMargin: 2_000,
                operationalRoom: 4_000,
                deprioritizeBelowTokens: 100,
                maxWithheldOutputs: 16,
                reRunSafeTools: ["read", "grep", "glob", "list"],
                excludedTools: [],
                // Identity factor, for the same fixture-neutrality reason the sibling suite
                // records: this file's subject is ROUTING, not counter arithmetic.
                anthropicTokenFactor: 1,
            },
            sunsetSteps: 6,
            stepProtection: 4,
            modeAutoThreshold: 300_000,
            modelModes: {},
            agentModes: {},
            disabledAgents: [],
            statusInjection: "event-gated",
            positionHints: false,
            topologyAtCheckpoint: false,
            ...contextAwarenessOverrides,
        },
        tools: {
            settings: { protectedTools: ["task", "write", "edit", "question"] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: ["task"] },
            prune: { permission: "allow" },
        },
        protectedFilePatterns: [],
        protectedUserMessages: true,
        commands: { enabled: true, protectedTools: [] },
        stepProtection: { enabled: false, steps: 4 },
        hostPermissions: { agentToolPermissions: new Map() },
        ...(compactionAuto !== undefined ? { compactionAuto } : {}),
    }
}

function makeState(tokens = 40_000, limit = 50_000): any {
    const state = createRawSessionState() as any
    state.agentName = "test-agent"
    state.contextAwareness.activated = true
    state.modelContextLimit = limit
    state.modelInputLimit = limit
    state.contextAwareness.usableCapacity = limit
    state.contextAwareness.lastTokenCount = tokens
    state.contextAwareness.lastUsagePct = Math.round((tokens / limit) * 100)
    state.resolvedMode = "optimize"
    return state
}

function humanMessage(id = "u1"): any {
    return {
        info: { id, sessionID: SESSION, role: "user", time: { created: 1_756_000_000_000 }, ...PROMPT_FIELDS },
        parts: [{ type: "text", text: "go", id: nextPartId(), messageID: id, sessionID: SESSION }],
    }
}

/** The notification-owning Task start, using real captured bytes so correlation is faithful. */
function taskStartMessage(id = "a-start", callID = "toolu_start_b7b"): any {
    return {
        info: { id, sessionID: SESSION, role: "assistant", time: { created: 1_756_000_050_000 } },
        parts: [
            { id: nextPartId(), type: "step-start" },
            {
                id: nextPartId(),
                type: "tool",
                tool: "task",
                callID,
                state: {
                    status: "completed",
                    input: { description: "run the analysis" },
                    metadata: { background: true, sessionId: CHILD, jobId: CHILD, parentSessionId: SESSION },
                    output: startedBytes(),
                },
            },
        ],
    }
}

/** The terminal callback. Body composed through the EXPORTED template helpers, so the fixture
 *  cannot drift from the envelope `matchCallbackEnvelope` validates. */
function callbackMessage(body: string, id = "cb1", state: "completed" | "error" = "completed"): any {
    const text = callbackEnvelopePrefix(CHILD, state) + body + callbackEnvelopeSuffix(state)
    return {
        info: { id, sessionID: SESSION, role: "user", time: { created: 1_756_000_100_000 }, ...PROMPT_FIELDS },
        parts: [{ id: nextPartId(), type: "text", synthetic: true, text, messageID: id, sessionID: SESSION }],
    }
}

function assistantWithTools(parts: any[], id = "a1"): any {
    return {
        info: {
            id,
            sessionID: SESSION,
            role: "assistant",
            time: { created: 1_756_000_120_000 },
            tokens: { input: 39_000, output: 1_000, cache: { read: 0, write: 0 } },
        },
        parts,
    }
}

function toolPart(callID: string, tool: string, output: string): any {
    return {
        id: nextPartId(),
        type: "tool",
        callID,
        tool,
        state: { status: "completed", input: { path: "/tmp/file" }, output },
    }
}

const bigBody = (words: number) => "async return body ".repeat(words)

/**
 * instruction → task start → callback → a tokenized assistant tail.
 *
 * `render()` RETURNS A FRESH ARRAY WITH IDENTICAL IDENTITIES, which is the whole reason this is a
 * factory rather than a function that rebuilds. OpenCode hands the transform a per-step rebuild
 * from SQLite: new objects, same MessageIDs and PartIDs, raw text restored. A helper that minted
 * new part ids each call would model a DIFFERENT region every step, and every cross-step
 * assertion here — byte-stable reapply, "still held", "not re-selected" — would be testing
 * region identity rather than the behaviour it names.
 *
 * THE BASE IS 46,000 AGAINST A 50,000 LIMIT, and that is calibration, not a magic number. The
 * projection is `lastTokenCount` plus fixed overheads (~3,040 here: the 3,000 future-ICM budget,
 * 65 per tool result, 10 per message); fixture CONTENT does not feed it, because the tokenized
 * assistant is the anchor and nothing accumulates after it. At 40,000 the projection lands at
 * 43,040 — below the 48,000 trigger — and nothing is ever withheld. Do not "simplify" this back.
 */
function scene(body: string, extraToolParts: any[] = [], idSuffix = "") {
    const callback = callbackMessage(body, `cb1${idSuffix}`)
    const base = [
        humanMessage(`u1${idSuffix}`),
        taskStartMessage(`a-start${idSuffix}`),
        callback,
        assistantWithTools(extraToolParts, `a1${idSuffix}`),
    ]
    const callbackPartId: string = callback.parts[0].id
    const target = asyncRegionTargetFor({
        parentMessageId: callback.info.id,
        partId: callbackPartId,
        region: "task_result",
    })
    assert.ok(target, "the fixture callback must mint a region target")
    return {
        key: asyncRegionKey(target!),
        callbackId: callback.info.id,
        callbackPartId,
        rawText: callback.parts[0].text as string,
        render: (): any[] => structuredClone(base),
    }
}

const callbackText = (msgs: any[], callbackId = "cb1"): string =>
    msgs.find((m) => m.info.id === callbackId).parts[0].text

/* ============================================================================================= *
 * A. Candidacy, selection and application — the routing itself
 * ============================================================================================= */
describe("CP-040 §4.7 — a classified callback region is an overflow candidate", () => {
    it("KERNEL selects a large region whose priced replacement preserves the envelope byte-for-byte", () => {
        const state = makeState(46_000, 50_000)
        const s = scene(bigBody(2_000))
        const msgs = s.render()
        const rawText = s.rawText
        const key = s.key

        const result = overflowSelectionFixture(state, makeConfig(), msgs)
        assert.ok(result.projection.projected > result.projection.triggerThreshold)
        assert.equal(result.selected.length, 1, "the region is the selected item")
        const selected = result.selected[0]
        assert.equal(selected.kind, "async-region")
        if (selected.kind !== "async-region") assert.fail("selected a tool, not the region")
        assert.equal(selected.regionKey, key)
        const entry = selected.entry
        assert.ok(entry, "the withholding record is stored beside the key")
        assert.equal(entry.parentSessionId, SESSION)
        assert.equal(entry.parentMessageId, "cb1")
        assert.equal(entry.childSessionId, CHILD)
        assert.equal(entry.region, "task_result")

        // DR-7: "replaces only that region's interior and preserves the exact envelope".
        // R47 retires the v1 part writer/registry here. Assert the actual value
        // priced by the retained selector. Core application + metadata reconstruction
        // are independently exercised by the real callback floor services guard.
        const after = selected.replacementText
        const prefix = callbackEnvelopePrefix(CHILD, "completed")
        const suffix = callbackEnvelopeSuffix("completed")
        assert.ok(after.startsWith(prefix), "the <task id=…> header survives verbatim")
        assert.ok(after.endsWith(suffix), "the closing tags survive verbatim")
        assert.notEqual(after, rawText, "and the interior actually changed")
        assert.ok(!after.includes("async return body"), "no raw body byte remains in the request")

        // The retained phase kernel is also real; this is not a claim that a
        // selection alone proves Core accepted a batch.
        enterOverflowPhase(state, result.projection.projected, noopLogger)
        assert.equal(state.contextAwareness.managementPhaseActive, true)
        assert.equal(state.phaseReason, "overflow")
    })

    it("KERNEL prices DR-7's template verbatim — an explicit prompt ruling, so the whole string", () => {
        const state = makeState(46_000, 50_000)
        const s = scene(bigBody(2_000))
        const msgs = s.render()
        const key = s.key

        const result = overflowSelectionFixture(state, makeConfig(), msgs)
        const selected = result.selected.find((candidate) => candidate.kind === "async-region" && candidate.regionKey === key)
        assert.ok(selected?.kind === "async-region")
        const entry = selected.entry
        const notice = buildOverflowRegionReplacementNotice(entry)
        const expected =
            callbackEnvelopePrefix(CHILD, "completed") + notice + callbackEnvelopeSuffix("completed")
        assert.equal(selected.replacementText, expected, "the actual selector's priced replacement is exactly the builder's bytes")

        // The distinct opener is the ruling; `this tool output` would be the drift it forbids.
        assert.ok(notice.startsWith("[ICM withheld this task return —"))
        assert.ok(notice.includes(`saved in parent session ${SESSION}`))
        assert.ok(notice.includes(`Callback: message cb1 · part ${msgs[2].parts[0].id}`))
        assert.ok(notice.includes(`Task transcript: ${CHILD}`))
    })

    it("KERNEL selection honours excludedTools:[\"task\"] — and selects the identical scene without it", () => {
        const excluded = makeState(46_000, 50_000)
        const excludedScene = scene(bigBody(2_000))
        const excludedMsgs = excludedScene.render()
        const excludedKey = excludedScene.key
        const excludedRaw = excludedScene.rawText

        const excludedSelection = overflowSelectionFixture(
            excluded,
            makeConfig({ overflowProtection: { ...makeConfig().contextAwareness.overflowProtection, excludedTools: ["task"] } }),
            excludedMsgs,
            new Set<string>(),
        )

        assert.equal(excludedSelection.selected.some((candidate) => candidate.kind === "async-region" && candidate.regionKey === excludedKey), false)
        assert.equal(callbackText(excludedMsgs), excludedRaw, "the body is untouched")

        // POSITIVE CONTROL — same scene, exclusion removed.
        const allowed = makeState(46_000, 50_000)
        const allowedMsgs = scene(bigBody(2_000)).render()
        const allowedSelection = overflowSelectionFixture(allowed, makeConfig(), allowedMsgs)
        assert.equal(allowedSelection.selected.filter((candidate) => candidate.kind === "async-region").length, 1,
            "without the exclusion the actual selector DOES choose the region")
    })

    it("KERNEL selection skips a region that is already ordinarily managed — and takes it when it is not", () => {
        const managed = makeState(46_000, 50_000)
        const managedScene = scene(bigBody(2_000))
        const managedMsgs = managedScene.render()
        const managedKey = managedScene.key
        const managedRaw = managedScene.rawText
        // A durable journal entry means the agent has already refined this body. Management wins:
        // withholding it would replace the agent's own text and then price the saving against
        // bytes the model was never shown.
        managed.manage.regionRevisions[managedKey] = [{ any: "revision" } as any]

        const managedSelection = overflowSelectionFixture(managed, makeConfig(), managedMsgs)

        assert.equal(managedSelection.selected.some((candidate) => candidate.kind === "async-region" && candidate.regionKey === managedKey), false)
        assert.equal(callbackText(managedMsgs), managedRaw)

        // POSITIVE CONTROL — identical scene, no journal entry.
        const unmanaged = makeState(46_000, 50_000)
        const unmanagedMsgs = scene(bigBody(2_000)).render()
        const unmanagedSelection = overflowSelectionFixture(unmanaged, makeConfig(), unmanagedMsgs)
        assert.equal(unmanagedSelection.selected.filter((candidate) => candidate.kind === "async-region").length, 1,
            "with no revision the actual selector DOES choose it")
    })

    it("does not re-select a region it has already withheld", () => {
        const state = makeState(46_000, 50_000)
        const s = scene(bigBody(2_000))
        const msgs = s.render()
        const key = s.key

        applyOverflowProtection(state, noopLogger, makeConfig(), msgs, new Set<string>())
        assert.equal(state.overflowWithheldRegionKeys.size, 1)
        assert.ok(state.lastOverflowProjection.withheldTokens > 0)

        // Withholding rewrote `lastTokenCount` down to the post-withholding projection, so the
        // next step would not trigger at all — and a test that never re-enters candidacy proves
        // nothing about re-selection. Force the trigger back on, then hand over a FRESH array as
        // OpenCode rebuilds it from SQLite, with the withholding record still held.
        state.contextAwareness.lastTokenCount = 46_000
        const nextMsgs = s.render()
        const second = applyOverflowProtection(
            state,
            noopLogger,
            makeConfig(),
            nextMsgs,
            new Set<string>(),
        )

        assert.equal(second.triggered, true, "candidacy really did run a second time")
        assert.equal(state.overflowWithheldRegionKeys.size, 1, "no duplicate key")
        assert.equal(
            second.withheldCount,
            0,
            "the already-withheld region is skipped, so its netSaved is not credited twice",
        )
    })

    /**
     * DR-7 places regions "after rerun-safe and caution candidates". Both halves are asserted
     * here because either alone is weak: that R1 is taken does not show R3 is deferred, and that
     * R3 is untouched does not show a tier rule rather than an empty candidate set.
     *
     * CALIBRATION A SUCCESSOR WILL TRIP OVER. The candidates' own bytes are inside the
     * projection, so `need = base + fixedOverhead + read + region − recoveryTarget`. Growing the
     * read grows the need by the same amount, and R1 can cover the whole need ONLY when the base
     * sits below the recovery target by more than the region's size — hence the 38,000 base here
     * against this file's usual 46,000. Raising it makes "R1 alone suffices" arithmetically
     * unreachable and the assertion below impossible to satisfy, whatever the product does.
     */
    it("KERNEL selection exhausts R1 before reaching R3, and reaches it when R1 cannot cover the need", () => {
        // R1 SUFFICIENT: the read alone closes the gap, so the region is never considered.
        const sufficient = makeState(38_000, 50_000)
        const sufficientScene = scene(bigBody(600), [
            toolPart("call-read", "read", "read output ".repeat(4_000)),
        ])
        const sufficientSelection = overflowSelectionFixture(
            sufficient,
            makeConfig(),
            sufficientScene.render(),
            new Set<string>(),
        )

        assert.equal(sufficientSelection.selected.some((candidate) => candidate.kind === "tool-output" && candidate.callID === "call-read"), true, "R1 goes first")
        assert.equal(
            sufficientSelection.selected.some((candidate) => candidate.kind === "async-region" && candidate.regionKey === sufficientScene.key),
            false,
            "and R3 is not entered at all once R1 covered the need",
        )

        // R1 INSUFFICIENT: the same shape with a base high enough that the read cannot close the
        // gap. The region IS then withheld — which is what makes the assertion above a tier rule
        // rather than an accident of an empty R3 candidate set.
        const insufficient = makeState(46_000, 50_000)
        const insufficientScene = scene(bigBody(1_200), [
            toolPart("call-read", "read", "read output ".repeat(3_000)),
        ])
        const insufficientSelection = overflowSelectionFixture(
            insufficient,
            makeConfig(),
            insufficientScene.render(),
            new Set<string>(),
        )

        assert.equal(insufficientSelection.selected.some((candidate) => candidate.kind === "tool-output" && candidate.callID === "call-read"), true, "R1 still first")
        assert.equal(
            insufficientSelection.selected.some((candidate) => candidate.kind === "async-region" && candidate.regionKey === insufficientScene.key),
            true,
            "and R3 is reached only because the reproducible tier was exhausted",
        )
    })
})

/* ============================================================================================= *
 * B. Reapply and clear — the overlay is re-derived every transform
 * ============================================================================================= */
describe("CP-040 §4.7 — region notices reapply and clear", () => {
    it("Native Core re-presents the same accepted region notice byte-identically on the next step", async () => {
        const actual = await nativeRegionFloor()
        try {
            assert.equal(actual.outcome.floor.accepted, "commit")
            assert.ok(actual.entry, "actual proved Core record reconstructed the locator")
            assert.ok(actual.shown.startsWith(actual.prefix) && actual.shown.endsWith(actual.suffix))
            assert.ok(!actual.shown.includes("async return body"))
            await actual.h.prepare("msg_region_next")
            const next = await readPolicyView(actual.h.context, actual.h.sid, actual.h.entry(), actual.h.config, actual.h.toolContext.logger)
            const part = next.messages.find((message) => message.info.id === actual.callback)!.parts.find((part) => part.type === "text")!
            assert.ok(part.type === "text")
            assert.equal(part.text, actual.shown, "Core replay keeps exactly the accepted notice/envelope bytes")
            const raw = await actual.h.core.domain.bodies(actual.h.sid, [actual.callback as any], { presented: false })
            assert.equal((raw[0] as any).text, actual.rawText, "replay never overwrote raw callback evidence")
        } finally { await actual.h.close() }
    })

    it("legacy overlay re-composes the notice byte-identically over the next step's raw bytes", () => {
        const state = makeState(46_000, 50_000)
        const s = scene(bigBody(2_000))
        const first = s.render()
        applyOverflowProtection(state, noopLogger, makeConfig(), first, new Set<string>())
        const withheldText = callbackText(first)

        // ANCHOR THE COMPARISON BEFORE MAKING IT. Without these two lines the test passes when
        // NOTHING is ever withheld — both sides are then the raw text and compare equal. That is
        // the Do-No-Harm 26 defect in its purest form: an equality assertion whose two sides
        // degrade together, so it cannot distinguish "reapplied byte-identically" from "no notice
        // was ever applied". Mutation-verified: emptying region candidacy leaves it green without
        // them, and kills it with them.
        assert.notEqual(withheldText, s.rawText, "precondition: step N actually withheld")
        assert.ok(withheldText.includes("[ICM withheld this task return —"), "and wrote the notice")

        // Step N+1: OpenCode hands back the RAW callback again — same identities, pristine text.
        const second = s.render()
        assert.equal(callbackText(second), s.rawText, "the rebuild really is raw before the walk")
        applyOverflowProtection(state, noopLogger, makeConfig(), second, new Set<string>())

        assert.equal(callbackText(second), withheldText, "byte-stable across steps")
    })

    it("clears when the callback message disappears — and holds while it is present", () => {
        const state = makeState(46_000, 50_000)
        const s = scene(bigBody(2_000))
        const msgs = s.render()
        const key = s.key
        applyOverflowProtection(state, noopLogger, makeConfig(), msgs, new Set<string>())
        assert.equal(state.overflowWithheldRegionKeys.has(key), true)

        // CONTROL: the callback still present keeps the record.
        const present = s.render()
        applyOverflowProtection(state, noopLogger, makeConfig(), present, new Set<string>())
        assert.equal(state.overflowWithheldRegionKeys.has(key), true, "still held while present")

        // The callback is gone (compressed away, or its parent removed).
        const gone = [humanMessage(), taskStartMessage(), assistantWithTools([])]
        applyOverflowProtection(state, noopLogger, makeConfig(), gone, new Set<string>())
        assert.equal(state.overflowWithheldRegionKeys.has(key), false, "record cleared with its source")
        assert.equal(state.overflowWithheldRegions.has(key), false, "and so is its metadata")
    })

    it("yields to ordinary management when a revision lands — and holds when none does", () => {
        const state = makeState(46_000, 50_000)
        const s = scene(bigBody(2_000))
        const msgs = s.render()
        const key = s.key
        applyOverflowProtection(state, noopLogger, makeConfig(), msgs, new Set<string>())
        assert.equal(state.overflowWithheldRegionKeys.has(key), true)

        // CONTROL: no revision, record survives another transform.
        applyOverflowProtection(state, noopLogger, makeConfig(), s.render(), new Set<string>())
        assert.equal(state.overflowWithheldRegionKeys.has(key), true)

        // A durable revision appears: management wins, withholding stands down.
        state.manage.regionRevisions[key] = [{ any: "revision" } as any]
        applyOverflowProtection(state, noopLogger, makeConfig(), s.render(), new Set<string>())
        assert.equal(state.overflowWithheldRegionKeys.has(key), false, "withholding yields to management")
    })

    it("clears rather than trusts a stored locator that disagrees with fresh classification", () => {
        // THE FOURTH CLEAR CONDITION, and the one with no CallID sibling: a withheld tool output
        // stores no locator, so it has nothing to disagree with. `regionEvidenceMatches` already
        // states the rule for the durable graph — "never selects a different target and never
        // silently trusts the stored copy" — and B7b's withholding half landed outside it.
        //
        // WHY IT HAD TEETH. The lookup key is derived from FRESH classification and the bytes are
        // sliced from the FRESH part, but the operation was emitted against the STORED
        // `parentMessageId`/`partId`. A stored locator disagreeing with its own key therefore
        // aimed the notice at a different message and part: the raw callback stays rendered while
        // some other part is overwritten.
        const state = makeState(46_000, 50_000)
        const s = scene(bigBody(2_000))
        const key = s.key
        applyOverflowProtection(state, noopLogger, makeConfig(), s.render(), new Set<string>())
        assert.equal(state.overflowWithheldRegionKeys.has(key), true, "precondition: withheld")

        // CONTROL, same scene, entry untouched: an AGREEING locator holds and reapplies. Without
        // this the test cannot distinguish "the gate cleared it" from "the walk never ran".
        const agreeing = s.render()
        applyOverflowProtection(state, noopLogger, makeConfig(), agreeing, new Set<string>())
        assert.equal(state.overflowWithheldRegionKeys.has(key), true, "an agreeing locator holds")
        assert.notEqual(callbackText(agreeing), s.rawText, "and its notice is written")

        // Corrupt ONLY the stored locator, leaving the key — the shape a fork bug, a future
        // writer, or a hand-edited sidecar could produce without passing through decode.
        state.overflowWithheldRegions.get(key)!.partId = "prt_not_the_callback_part"

        // ISOLATION, not decoration: `reapplyWithheldNotices` runs unconditionally at the top of
        // `applyOverflowProtection`, BEFORE any projection, so the clear walk still fires here.
        // Dropping the base below the trigger (fixture header: 40,000 projects to ~43,040 against
        // a 48,000 trigger) stops NEW withholding from immediately re-selecting the region with a
        // fresh, correct entry — which would mask the clear and make this test assert nothing.
        state.contextAwareness.lastTokenCount = 40_000
        const corrupted = s.render()
        applyOverflowProtection(state, noopLogger, makeConfig(), corrupted, new Set<string>())

        assert.equal(state.overflowWithheldRegionKeys.has(key), false, "cleared, not trusted")
        assert.equal(state.overflowWithheldRegions.has(key), false, "and its metadata with it")
        assert.equal(
            callbackText(corrupted),
            s.rawText,
            "fail-closed direction: the callback renders RAW rather than a misaimed notice",
        )
    })
})

/* ============================================================================================= *
 * B1b. The correlation view — a compress that folds the correlated Task stub
 *
 * THE DEFECT THESE PIN (adversarial audit F1, behaviourally confirmed at 663fc72). Both region
 * walks classified the POST-management array. `applyManagement` folds compressed messages out of
 * it in place, so a compress covering the Task-start stub's message removed the correlation
 * source while leaving the callback body in the request. The callback then reported
 * `not-classified`, its key never entered `seen`, the trailing sweep cleared the withholding, and
 * the raw body re-entered the request — while candidacy shared the same blindness and could not
 * take it back. Lane B5 had already split these two views for the canonical writer and named the
 * failure ("a rendered-view fact masquerading as a correlation fact"); B7b's walks landed outside
 * that split.
 *
 * WHY EACH TEST HAS A MATCHED CONTROL. "The withholding held" cannot on its own distinguish the
 * fix from a walk that never ran, and "it cleared" cannot distinguish the defect from a scene
 * that never withheld. Each case therefore renders ONE fixture two ways and asserts opposite
 * outcomes — with and without the pre-management view, and with and without the stub present.
 * ============================================================================================= */
describe("CP-040 §4.7 — region withholding survives a compress that folds the Task-start stub", () => {
    /**
     * The array a compress leaves behind: the SAME message objects, minus the folded one. That
     * identity-sharing is production's shape — `applyManagement` splices `output.messages` in
     * place, and the transform's snapshot is a shallow copy — so a test that rebuilt the messages
     * would be modelling a different conversation rather than a folded one.
     */
    const foldTaskStart = (raw: any[]): any[] => raw.filter((m) => m.info.id !== "a-start")

    it("reapplies the notice when the pre-management view is supplied — and clears without it", () => {
        // ── Arm A: the production wiring. Classification sees the stub; the write lands in the
        //    presented array.
        const held = makeState(46_000, 50_000)
        const s = scene(bigBody(2_000))
        applyOverflowProtection(held, noopLogger, makeConfig(), s.render(), new Set<string>())
        assert.equal(held.overflowWithheldRegionKeys.has(s.key), true, "precondition: withheld")

        const rawView = s.render()
        const presented = foldTaskStart(rawView)
        assert.equal(presented.length, rawView.length - 1, "precondition: the stub really is folded")
        assert.equal(
            presented.some((m) => m.info.id === s.callbackId),
            true,
            "precondition: the callback itself is still in the request",
        )

        applyOverflowProtection(
            held,
            noopLogger,
            makeConfig(),
            presented,
            new Set<string>(),
            classifyAsyncCallbacks(rawView),
        )

        assert.equal(
            held.overflowWithheldRegionKeys.has(s.key),
            true,
            "the record survives a fold of its correlation source",
        )
        assert.notEqual(
            callbackText(presented),
            s.rawText,
            "and the notice is re-composed over the still-sent body",
        )
        assert.ok(callbackText(presented).includes("[ICM withheld this task return —"))

        // ── Arm B: THE DISCRIMINATION CONTROL — same fixture, same fold, presented view only.
        //    This is the documented degradation `buildRawBackgroundTaskIndex` describes, and it
        //    is what the walks did unconditionally before this lane. Without this arm, Arm A
        //    passes on a build that ignores the parameter entirely.
        const swept = makeState(46_000, 50_000)
        const s2 = scene(bigBody(2_000))
        applyOverflowProtection(swept, noopLogger, makeConfig(), s2.render(), new Set<string>())
        assert.equal(swept.overflowWithheldRegionKeys.has(s2.key), true, "precondition: withheld")

        const presentedOnly = foldTaskStart(s2.render())
        applyOverflowProtection(swept, noopLogger, makeConfig(), presentedOnly, new Set<string>())

        assert.equal(
            swept.overflowWithheldRegionKeys.has(s2.key),
            false,
            "with no correlation view the sweep clears it",
        )
        assert.equal(
            callbackText(presentedOnly),
            s2.rawText,
            "and the raw body is what re-enters the request",
        )
    })

    it("re-withholds once the stub returns — the cause is the stub, not the callback", () => {
        // ESTABLISHES CAUSE, not symptom. The two arms above show the correlation VIEW decides
        // the outcome; this shows the stub's PRESENCE does, on the presented view alone. Without
        // it, "supplying a wider array fixed it" is compatible with any number of differences
        // between the two arrays.
        const state = makeState(46_000, 50_000)
        const s = scene(bigBody(2_000))
        applyOverflowProtection(state, noopLogger, makeConfig(), s.render(), new Set<string>())
        assert.equal(state.overflowWithheldRegionKeys.has(s.key), true, "precondition: withheld")

        const folded = foldTaskStart(s.render())
        applyOverflowProtection(state, noopLogger, makeConfig(), folded, new Set<string>())
        assert.equal(state.overflowWithheldRegionKeys.has(s.key), false, "cleared while folded")
        assert.equal(callbackText(folded), s.rawText, "and rendering raw")

        // The stub comes back — a compression undo, or a range that no longer covers it.
        // Withholding rewrote `lastTokenCount` on the way through, so restore the trigger or
        // candidacy never runs and the assertion below would prove nothing.
        state.contextAwareness.lastTokenCount = 46_000
        const restored = s.render()
        applyOverflowProtection(state, noopLogger, makeConfig(), restored, new Set<string>())

        assert.equal(
            state.overflowWithheldRegionKeys.has(s.key),
            true,
            "the identical presented view re-withholds once its stub is back",
        )
        assert.notEqual(callbackText(restored), s.rawText, "and the body is out of the request again")
    })

    it("candidacy reaches a region whose stub was folded — and cannot without the raw view", () => {
        // THE SECOND HALF OF F1. The sweep's clear was survivable in principle if the next
        // projection could re-select the region; it could not, because candidacy classified the
        // same blinded array. This asserts the lever exists at first withholding too, with no
        // prior record in play.
        const withRaw = makeState(46_000, 50_000)
        const s = scene(bigBody(2_000))
        const rawView = s.render()
        const presented = foldTaskStart(rawView)

        const result = applyOverflowProtection(
            withRaw,
            noopLogger,
            makeConfig(),
            presented,
            new Set<string>(),
            classifyAsyncCallbacks(rawView),
        )

        assert.equal(result.triggered, true, "the projection really crossed the trigger")
        assert.equal(withRaw.overflowWithheldRegionKeys.has(s.key), true, "the region is withheld")
        assert.equal(result.withheldCount, 1)

        // CONTROL — identical scene and identical fold, presented view only.
        const withoutRaw = makeState(46_000, 50_000)
        const s2 = scene(bigBody(2_000))
        const presentedOnly = foldTaskStart(s2.render())

        const control = applyOverflowProtection(
            withoutRaw,
            noopLogger,
            makeConfig(),
            presentedOnly,
            new Set<string>(),
        )

        assert.equal(control.triggered, true, "the same projection crossed the same trigger")
        assert.equal(
            withoutRaw.overflowWithheldRegionKeys.has(s2.key),
            false,
            "but the region is unreachable to candidacy",
        )
        assert.equal(callbackText(presentedOnly), s2.rawText, "so its body stays in the request")
    })

    it("still clears when the CALLBACK's own message is folded, raw view or not", () => {
        // THE INVARIANT THE FIX MUST NOT BREAK. Presence is judged over the presented array and
        // only correlation comes from the raw view. If the raw view were used for presence too, a
        // callback the provider no longer receives would keep its withholding forever — trading
        // one leak for a permanent leak of state.
        const state = makeState(46_000, 50_000)
        const s = scene(bigBody(2_000))
        applyOverflowProtection(state, noopLogger, makeConfig(), s.render(), new Set<string>())
        assert.equal(state.overflowWithheldRegionKeys.has(s.key), true, "precondition: withheld")

        const rawView = s.render()
        const withoutCallback = rawView.filter((m) => m.info.id !== s.callbackId)
        applyOverflowProtection(
            state,
            noopLogger,
            makeConfig(),
            withoutCallback,
            new Set<string>(),
            classifyAsyncCallbacks(rawView),
        )

        assert.equal(
            state.overflowWithheldRegionKeys.has(s.key),
            false,
            "the callback is gone from the request, so the record goes with it",
        )
        assert.equal(state.overflowWithheldRegions.has(s.key), false, "metadata too")
    })
})

/* ============================================================================================= *
 * B1b. THE SAME CORRELATION LOSS BY A DIFFERENT MECHANISM — an ordinary PRUNE of the stub.
 *
 * WHAT THE PREVIOUS FIX REACHED, AND WHAT IT DID NOT. Passing a pre-management SNAPSHOT closed
 * the compress case: a folded stub is absent from the presented array but present in the
 * snapshot. It closed nothing else, because the snapshot was `[...output.messages]` — a shallow
 * array copy that shares part OBJECTS with the array `applyManagement` then mutates in place.
 * `removeManagedToolOutputs` writes `part.state.output`, `finalized` reads
 * `state.output.startsWith(taskStartStubPrefix(...))`, and `task` is not among the
 * `question | edit | write` tools that mutator skips. So promoting and pruning a Task stub —
 * an ordinary, reachable operation — reproduced F1 exactly, through the snapshot.
 *
 * The remedy is to pass the finished CORRELATION VERDICT rather than an array to classify later.
 * These tests drive production's real mutator (`applyManagement`) rather than hand-writing the
 * replacement bytes, so the scene cannot model a prune the runtime does not perform.
 *
 * EVERY ARM IS MATCHED. The only variable between a passing and failing arm is WHEN the verdict
 * is taken, and each control asserts its own premise — that a post-prune verdict genuinely stops
 * classifying — so a control that silently still classified could not be mistaken for evidence.
 * ============================================================================================= */
describe("CP-040 §4.7 — region withholding survives a prune of the Task-start stub's output", () => {
    /** The notification-owning stub's CallID, read off the rendered array. */
    const stubCallId = (msgs: any[]): string => {
        for (const m of msgs) {
            for (const p of m.parts ?? []) {
                if (p.type === "tool" && p.tool === "task" && p.callID) return p.callID
            }
        }
        assert.fail("precondition — the scene carries a notification-owning Task stub")
    }

    /** One transform: classify, then let production's own mutator prune the stub in place. */
    const stepWithPrunedStub = (state: any, msgs: any[]) => {
        seedCurrentOutputRepresentation(state, { callId: stubCallId(msgs) })
        const verdict = classifyAsyncCallbacks(msgs)
        applyManagement(state, noopLogger, makeConfig(), msgs)
        const stub = msgs.flatMap((m: any) => m.parts ?? []).find((p: any) => p.tool === "task")
        assert.equal(
            stub.state.output,
            REMOVED_TOOL_OUTPUT_REPLACEMENT,
            "premise — the correlation source's own output really was replaced",
        )
        return verdict
    }

    it("reapply holds the notice with the pre-management verdict — and sweeps with a post-prune one", () => {
        // ── Arm A: production wiring. The verdict is taken before `applyManagement` mutates.
        const held = makeState(46_000, 50_000)
        const s = scene(bigBody(2_000))
        applyOverflowProtection(held, noopLogger, makeConfig(), s.render(), new Set<string>())
        assert.equal(held.overflowWithheldRegionKeys.has(s.key), true, "precondition: withheld")

        const presented = s.render()
        const verdict = stepWithPrunedStub(held, presented)
        applyOverflowProtection(held, noopLogger, makeConfig(), presented, new Set<string>(), verdict)

        assert.equal(
            held.overflowWithheldRegionKeys.has(s.key),
            true,
            "the record survives a prune of its correlation source",
        )
        assert.ok(
            callbackText(presented).includes("[ICM withheld this task return —"),
            "and the notice is re-composed over the still-sent body",
        )

        // ── Arm B: THE DISCRIMINATION CONTROL — same fixture, same prune, verdict taken after.
        const swept = makeState(46_000, 50_000)
        const s2 = scene(bigBody(2_000))
        applyOverflowProtection(swept, noopLogger, makeConfig(), s2.render(), new Set<string>())
        assert.equal(swept.overflowWithheldRegionKeys.has(s2.key), true, "precondition: withheld")

        const presentedOnly = s2.render()
        stepWithPrunedStub(swept, presentedOnly)
        const lateVerdict = classifyAsyncCallbacks(presentedOnly)
        assert.notEqual(
            (lateVerdict.get(s2.callbackId) as any)?.kind,
            "classified",
            "premise of this control — a post-prune verdict genuinely loses the correlation",
        )

        applyOverflowProtection(
            swept,
            noopLogger,
            makeConfig(),
            presentedOnly,
            new Set<string>(),
            lateVerdict,
        )

        assert.equal(
            swept.overflowWithheldRegionKeys.has(s2.key),
            false,
            "with the old timing the sweep clears it",
        )
        assert.equal(
            callbackText(presentedOnly),
            s2.rawText,
            "and the raw body is what re-enters the request",
        )
    })

    it("candidacy reaches a region whose stub was pruned — and cannot with a post-prune verdict", () => {
        // THE SECOND HALF, with no prior record in play: the lever must exist at FIRST withholding
        // too, or a swept region could never be re-taken.
        const withVerdict = makeState(46_000, 50_000)
        const s = scene(bigBody(2_000))
        const presented = s.render()
        const verdict = stepWithPrunedStub(withVerdict, presented)

        const result = applyOverflowProtection(
            withVerdict,
            noopLogger,
            makeConfig(),
            presented,
            new Set<string>(),
            verdict,
        )

        assert.equal(result.triggered, true, "the projection really crossed the trigger")
        assert.equal(withVerdict.overflowWithheldRegionKeys.has(s.key), true, "the region is withheld")
        assert.equal(result.withheldCount, 1)

        // CONTROL — identical scene, identical prune, verdict taken after the mutation.
        const withoutVerdict = makeState(46_000, 50_000)
        const s2 = scene(bigBody(2_000))
        const presentedOnly = s2.render()
        stepWithPrunedStub(withoutVerdict, presentedOnly)

        const control = applyOverflowProtection(
            withoutVerdict,
            noopLogger,
            makeConfig(),
            presentedOnly,
            new Set<string>(),
            classifyAsyncCallbacks(presentedOnly),
        )

        assert.equal(control.triggered, true, "the same projection crossed the same trigger")
        assert.equal(
            withoutVerdict.overflowWithheldRegionKeys.has(s2.key),
            false,
            "but the region is unreachable to candidacy",
        )
        assert.equal(callbackText(presentedOnly), s2.rawText, "so its body stays in the request")
    })
})

/* ============================================================================================= *
 * B2. The decode boundary — §5.2's fail-closed contract, which B7b's fields bypassed
 * ============================================================================================= */
describe("CP-040 §5.2 — persisted region withholding is validated, not merely installed", () => {
    // A minimal v6 parsed sidecar. The region GRAPH is required from v6 and empty here, which is
    // the ordinary overflow-only shape: withholding is a transport act over a freshly classified
    // callback, so it creates no `regionEvidence` record.
    const v6 = (over: any = {}): any => ({
        persistedVersion: 6,
        manage: { regionEvidence: {}, regionRevisions: {} },
        ...over,
    })
    const validate = (parsed: any): void =>
        validatePersistedV4(parsed, PERSISTED_VERSION, SESSION, "/tmp/sidecar.json")

    /** A real canonical key and a locator that recomputes to it — never hand-rolled. */
    function withheldPair() {
        const s = scene(bigBody(10))
        return {
            key: s.key,
            entry: {
                parentSessionId: SESSION,
                parentMessageId: s.callbackId,
                partId: s.callbackPartId,
                region: "task_result",
                childSessionId: CHILD,
                estimatedTokens: 1_234,
            },
        }
    }

    it("accepts a well-formed pair — the positive control the rejections below rest on", () => {
        const { key, entry } = withheldPair()
        assert.doesNotThrow(() =>
            validate(
                v6({ overflowWithheldRegionKeys: [key], overflowWithheldRegions: { [key]: entry } }),
            ),
        )
        // And absence stays legal: an older sidecar omits both and restores to empty.
        assert.doesNotThrow(() => validate(v6()))
    })

    it("rejects the malformed shape that used to decode clean", () => {
        // THE AUDIT'S LITERAL PROBE. Before this lane `validatePersistedV4` rejected malformed
        // region EVIDENCE and accepted this, after which `state.ts` installed `new Set("not-an-
        // array")` — the character set n,o,t,-,a,r,y — as withheld region keys.
        assert.throws(
            () =>
                validate(
                    v6({ overflowWithheldRegionKeys: "not-an-array", overflowWithheldRegions: {} }),
                ),
            /overflowWithheldRegionKeys is not an array/,
        )
    })

    it("rejects a key whose stored locator does not recompute to it", () => {
        // The decode-side half of the runtime gate above. Recompute-and-compare, exactly as the
        // graph validator does it: asserting a key merely EXISTS passes on precisely this entry.
        const { key, entry } = withheldPair()
        assert.throws(
            () =>
                validate(
                    v6({
                        overflowWithheldRegionKeys: [key],
                        overflowWithheldRegions: {
                            [key]: { ...entry, partId: "prt_a_different_part" },
                        },
                    }),
                ),
            /is not its own locator's canonical key/,
        )
    })

    it("rejects a broken pairing in both directions", () => {
        const { key, entry } = withheldPair()
        assert.throws(
            () => validate(v6({ overflowWithheldRegionKeys: [key] })),
            /must be present together/,
            "keys without metadata mark regions withheld that no notice can be built for",
        )
        assert.throws(
            () => validate(v6({ overflowWithheldRegions: { [key]: entry } })),
            /must be present together/,
            "metadata without keys is unreachable state",
        )
        assert.throws(
            () =>
                validate(
                    v6({ overflowWithheldRegionKeys: [key, "region:orphan"], overflowWithheldRegions: { [key]: entry } }),
                ),
            /entries for 2 withheld keys/,
        )
    })
})

/* ============================================================================================= *
 * C. The agent-facing directive
 * ============================================================================================= */
describe("CP-040 §4.7 — the overflow directive names a withheld region", () => {
    it("lists the region and does NOT claim nothing was withheld", () => {
        const state = makeState(46_000, 50_000)
        const msgs = scene(bigBody(2_000)).render()
        applyOverflowProtection(state, noopLogger, makeConfig(), msgs, new Set<string>())

        const text = buildOverflowDirectiveText(state, makeConfig())

        assert.ok(text.includes("· task return (message cb1) ~"), "the region is itemised")
        assert.ok(
            text.includes("ICM withheld the output(s) below"),
            "the withheld opening, not the could-not-withhold one",
        )
        assert.ok(
            !text.includes("No text tool output was withheld"),
            "a region-only event must not report an empty recovery",
        )
    })

    it("leaves the tool-output line byte-identical — the shared composer changed nothing", () => {
        const state = makeState(46_000, 50_000)
        const msgs = scene(bigBody(200), [toolPart("call-read", "read", "read output ".repeat(2_000))]).render()
        applyOverflowProtection(state, noopLogger, makeConfig(), msgs, new Set<string>())

        const text = buildOverflowDirectiveText(state, makeConfig())
        assert.ok(state.overflowWithheldCallIds.has("call-read"))
        assert.ok(text.includes("· read (call call-read) ~"), "the pre-existing tool line shape stands")
    })
})

/* ============================================================================================= *
 * D. Persistence — the two fields were process-local until this lane
 * ============================================================================================= */
describe("CP-040 §4.7 — region withholding survives a snapshot", () => {
    it("snapshots both the keys and their entries", () => {
        const state = makeState(46_000, 50_000)
        const s = scene(bigBody(2_000))
        const msgs = s.render()
        const key = s.key
        applyOverflowProtection(state, noopLogger, makeConfig(), msgs, new Set<string>())

        const snapshot: any = snapshotPersistedSessionState(state as any, SESSION).session

        assert.deepEqual(snapshot.overflowWithheldRegionKeys, [key])
        assert.equal(snapshot.overflowWithheldRegions[key].parentMessageId, "cb1")
        assert.equal(snapshot.overflowWithheldRegions[key].childSessionId, CHILD)
        assert.ok(
            snapshot.overflowWithheldRegions[key].estimatedTokens > 0,
            "the token estimate travels so the notice rebuilds byte-identically after a restart",
        )
    })

    it("stores metadata only — never the raw callback body", () => {
        const state = makeState(46_000, 50_000)
        const msgs = scene(bigBody(2_000)).render()
        applyOverflowProtection(state, noopLogger, makeConfig(), msgs, new Set<string>())

        const snapshot: any = snapshotPersistedSessionState(state as any, SESSION).session

        // PROVE THE RECORD EXISTS BEFORE PROVING WHAT IT OMITS. An "does not contain" assertion
        // over an EMPTY object is trivially true, so without this the test passes when nothing was
        // ever withheld — it could not distinguish "metadata only" from "nothing recorded at all".
        // Mutation-verified: emptying region candidacy leaves it green without this line.
        assert.equal(Object.keys(snapshot.overflowWithheldRegions).length, 1, "a record was stored")

        assert.ok(
            !JSON.stringify(snapshot.overflowWithheldRegions).includes("async return body"),
            "the raw body stays in OpenCode session storage, exactly as a withheld tool output's does",
        )
    })
})

/* ============================================================================================= *
 * E. Body-tool parity — the site the succession relay did not list
 * ============================================================================================= */
describe("CP-040 §4.7 — a withheld region is bodyless at a body tool", () => {
    it("rejects body operations while withheld, and supports them when it is not", () => {
        const state = makeState(46_000, 50_000)
        const s = scene(bigBody(2_000))
        const msgs = s.render()
        const key = s.key

        // CONTROL FIRST: before withholding, the region is a supported body target.
        // EMPTY EVIDENCE STORE ON PURPOSE. This scene installs no revision, so it records no
        // evidence; passing an empty store states that and keeps the subject overflow selection.
        // A populated store would add an integrity question to a test about withholding.
        const before = materializeRegionRef(
            buildAsyncRegionContext(state as any, msgs as any),
            "msg0003-task_result",
            "cb1",
            {},
        )
        assert.ok(before, "the ref resolves to a live region")
        assert.equal(before!.active.kind, "raw")
        assert.equal(
            classifyAsyncRegionOperation(before!.active, "extract-distill").kind,
            "supported",
            "a raw region is refinable",
        )

        // Withhold it, then ask the same question through the same builder.
        applyOverflowProtection(state, noopLogger, makeConfig(), msgs, new Set<string>())
        assert.equal(state.overflowWithheldRegionKeys.has(key), true)

        const after = materializeRegionRef(
            buildAsyncRegionContext(state as any, msgs as any),
            "msg0003-task_result",
            "cb1",
            {},
        )
        assert.ok(after)
        assert.equal(
            after!.active.kind,
            "bodyless",
            "PARITY: a withheld tool output materializes external-bodyless{overflow-withheld}; " +
                "before this lane a withheld REGION stayed body-manageable, so an agent could " +
                "refine raw bytes the model was never shown",
        )
        assert.equal(
            (after!.active as any).reason,
            "overflow-withheld",
            "and the reason names the act ICM performed",
        )
        assert.equal(classifyAsyncRegionOperation(after!.active, "extract-distill").kind, "reject")
    })
})

/* ============================================================================================= *
 * F. Fork — the withholding record is remapped, not copied
 *
 * A region has no CallID, so `copiedCallIDs` — the filter every other overflow field uses — cannot
 * see it. The record is instead re-derived from the CHILD's own classification, which is why these
 * tests hand `remapForkedState` a genuinely different episode rather than the same one twice.
 * ============================================================================================= */
describe("CP-040 §4.7 — region withholding survives a fork", () => {
    const forkFixture = () => {
        const src = scene(bigBody(400), [], "-src")
        const child = scene(bigBody(400), [], "-child")
        const state = makeState(46_000, 50_000)
        applyOverflowProtection(state, noopLogger, makeConfig(), src.render(), new Set<string>())
        assert.equal(state.overflowWithheldRegionKeys.has(src.key), true, "precondition: withheld")
        const source: any = snapshotPersistedSessionState(state as any, SESSION)
        const sourceRaw = src.render(), targetRaw = child.render()
        assert.equal(sourceRaw.length, targetRaw.length)
        const payload: any = {
            sourceSessionID: SESSION,
            targetSessionID: SESSION,
            messageIDMap: Object.fromEntries(sourceRaw.map((message, i) => [message.info.id, targetRaw[i].info.id])),
            partIDMap: Object.fromEntries(sourceRaw.flatMap((message, i) => {
                assert.equal(message.parts.length, targetRaw[i].parts.length)
                return message.parts.map((part: { id: string }, j: number) => [part.id, targetRaw[i].parts[j].id])
            })),
            copiedCallIDs: ["toolu_start_b7b"],
        }
        return { src, child, source, payload }
    }

    it("recomputes the key from remapped ids — and drops it when the callback was not copied", async () => {
        const { remapCurrentForkedState } = await import("../lib/fork.js")
        const { src, child, source, payload } = forkFixture()

        const remapped: any = remapCurrentForkedState(source, src.render(), payload, child.render()).session

        assert.deepEqual(remapped.overflowWithheldRegionKeys, [child.key], "the CHILD's key")
        assert.equal(
            remapped.overflowWithheldRegions[src.key],
            undefined,
            "and never the parent's — the key encodes the parent's raw ids",
        )
        const entry = remapped.overflowWithheldRegions[child.key]
        assert.equal(entry.parentMessageId, child.callbackId)
        assert.equal(entry.partId, child.callbackPartId)
        assert.equal(entry.childSessionId, CHILD, "the subagent session is not forked")
        assert.ok(entry.estimatedTokens > 0, "the estimate travels so the notice rebuilds")

        // NEGATIVE, same fixture: the callback message was not carried into the child. "Not
        // copied" is expected prefix absence, filtered before verification rather than a mismatch.
        const withoutCallback = {
            ...payload,
            messageIDMap: Object.fromEntries(Object.entries(payload.messageIDMap).filter(([id]) => id !== src.callbackId)),
            partIDMap: Object.fromEntries(Object.entries(payload.partIDMap).filter(([id]) => id !== src.callbackPartId)),
        }
        const dropped: any = remapCurrentForkedState(source, src.render(), withoutCallback, child.render().filter((message) => message.info.id !== child.callbackId)).session
        assert.deepEqual(dropped.overflowWithheldRegionKeys, [], "dropped, not carried un-remapped")
        assert.deepEqual(dropped.overflowWithheldRegions, {})
    })

    it("fails the fork closed when a record still names a SOURCE message", async () => {
        const { remapCurrentForkedState } = await import("../lib/fork.js")
        const { src, child, source, payload } = forkFixture()
        const envelope = remapCurrentForkedState(source, src.render(), payload, child.render())
        const remapped: any = envelope.session
        const childMessages = child.render()

        // CONTROL FIRST: the correctly remapped state raises nothing on this field.
        assert.doesNotThrow(() => decodeCandidateV7(Buffer.from(JSON.stringify(envelope)), childMessages), "a properly remapped record validates")

        // The F-1 defect shape: a carried-but-un-remapped record is a SOURCE id in a target
        // sidecar. `checkCallIDs` cannot catch it for this class — a region has no CallID — so
        // without the MessageID check the fork would ship a notice naming a message the child
        // does not have.
        const corrupted: any = {
            ...remapped,
            overflowWithheldRegions: {
                [child.key]: {
                    ...remapped.overflowWithheldRegions[child.key],
                    parentMessageId: src.callbackId,
                },
            },
        }
        assert.throws(() => decodeCandidateV7(Buffer.from(JSON.stringify({ ...envelope, session: corrupted })), childMessages), "an un-remapped source id must fail the current envelope closed")
    })
})

/**
 * CP-ctx-047 10.2 ROW 18 - OBSERVATION AVAILABLE vs. UNAVAILABLE.
 *
 * THE ROW, IN ITS OWN TERMS. "Observation available vs. unavailable | reads alike as: a management
 * step | must diverge: figure, queue line and starvation footer render in BOTH." Row 18 is the one
 * confusable pair whose "must diverge" cell names an INVARIANCE rather than a divergence. What
 * varies is the map; what must NOT vary is the rest of the carrier. It is the acceptance test for
 * 3.4's "Map failure never suppresses the rest ... The map's absence is disclosed; it licenses
 * nothing and blocks nothing", for 2.7's hard constraint that "diagnostic unavailability never
 * fails transport and never suppresses the independent status figure or queue feedback", for
 * 2.6's "Observer failure has no authority over anything else", and for 9 row 5's "map failure
 * never suppresses status".
 *
 * WHY IT DID NOT CLOSE ON THE B3 REPAIR. B3 fixed the starvation footer's POPULATION, and the
 * closing note recorded the gap precisely: "The footer now renders where the defective population
 * made it unreachable, which row 18 needs, but nothing in this repair varies observation
 * availability, and that contrast is what the row tests." Every existing arm runs with a healthy
 * observation. A fixture that cannot express the difference cannot test it.
 *
 * THE MINIMAL PAIR, AND THE ONE FIELD THAT DIVIDES IT. Both arms run the SAME transform over the
 * SAME config, the SAME text, and the SAME seeded queue. They differ in ONE field: the model the
 * transcript's completed assistant reading was produced by.
 *
 *   AVAILABLE    the assistant reading and the current request name the same model, so step 3's
 *                `requestMatchesOrdinaryReading` (ordinary-counter-epoch.ts:199) passes, the
 *                unregistered identity resolves the registry's legacy descriptor, and step 4
 *                returns DECLARED FALLBACK - a real counter, a rendered grid. This arm is not
 *                novel: the control in `cp047-closing-transform-topology.test.ts` already proves a
 *                real grid is reachable in this harness.
 *
 *   UNAVAILABLE  the assistant reading names a DIFFERENT provider/model than the current request.
 *                `hydrateCurrentModelLimits` (hooks.ts:2012) sets `modelLimitsFor` from the current
 *                request, `requestMatchesOrdinaryReading` fails on `providerId`, and the decision
 *                is `unavailable (current request does not match the accepted reading)`.
 *
 * That is not a contrived lever. It is the mid-session model-switch case - the last completed
 * reading is for one model and the request is for another - which this project has separately
 * observed firing in 3 of 400 production sessions.
 *
 * THE FIRST ATTEMPT AT THIS LEVER FAILED, AND WHY IS WORTH KEEPING. The obvious construction is to
 * seed `ordinaryReadingIdentity`/`ordinaryCounterEpoch` directly for a foreign model - and it does
 * not work, because the transform REPAIRS that state before the observation runs:
 * `applyContextUsageTransition` (hooks.ts:854) re-derives `ordinaryReadingIdentity` from the
 * transcript's selected provider reading on every accounting step, and `updateContextUsage` is
 * called at `hooks.ts:2020`, well ahead of the topology build at `:2294`. Both arms therefore
 * rendered a byte-identical grid and the "pair" tested nothing - the fixture could not express the
 * difference it was built to test. The repair is to state the divergence in the TRANSCRIPT, which
 * is the input the transform derives from, rather than in the state it derives.
 *
 * The consequence bounds what any future work can do here: at transform level the counter's state
 * is not seedable, so a test that needs a particular counter decision must arrange the transcript
 * and the request to produce it.
 *
 * INDEPENDENCE IS TRACED, NOT ASSUMED. The lever is sound only if it cannot reach the three members
 * by another route. `formatContextFigure` (inject.ts:89-109) reads `lastTokenCount`,
 * `lastUsagePct`, `modelContextLimit`, `modelInputLimit` and `usableCapacity`;
 * `decideObservationCounter` reads `ordinaryCounterEpoch`, `ordinaryReadingIdentity`,
 * `modelLimitsFor` and `ordinaryCounters`. A tree-wide read of `modelLimitsFor` finds consumers
 * only in the counter decision, reading-provenance, and hooks logging. The two input sets are
 * disjoint. The queue line reads `stagedOps`; the footer's population reads `toolParameters`,
 * `manageableIdMap` and policy. Neither touches the counter.
 *
 * THE CAUSE IS NOT THE POINT, SO A SECOND CAUSE IS EXERCISED. `buildTopologyObservation` has five
 * unavailability producers (topology-observation.ts:43-50). Keying the whole row on one of them
 * would test one observable form of the phenomenon rather than the phenomenon. The transform can
 * only reach the counter causes - `callbackVerdictsFrom` always returns an array and
 * `renderSnapshot.view.activeBlocks` is always present, so `censusIncomplete` is unreachable there,
 * and an empty presented array returns from injection before anything renders. The second group
 * below therefore drives the adapter and injection directly to reach `census walk incomplete`, and
 * asserts the same invariance. Same claim, different producer.
 *
 * WHAT THIS FILE MEASURES ABOUT THE SUITE. No current defect couples the carrier members to the
 * observation: `insertManagementContext` pushes `topologyBlock` at :1531-1536 and computes the
 * figure, queue line and footer from their own inputs with no branch on it, and `hooks.ts` calls
 * injection unconditionally after assigning the block. So the restoring-mutation count against
 * CURRENT code is zero by construction, and that is reported as a TYPE-1 zero - the class was
 * invisible to the suite because nothing in the suite varied availability - not as a near miss.
 * What the file therefore establishes is that its assertions CAN fail: each is calibrated against a
 * deliberate coupling mutation, and the negative controls below prove the "renders in both"
 * assertions are not satisfied by unconditional rendering.
 *
 * ONE THING THIS FILE DELIBERATELY DOES NOT CLAIM. An observation that THROWS is a different
 * failure mode from an observation that is UNAVAILABLE. `hooks.ts:2294` has no try/catch, so a
 * throw in `buildTopologyView` would take injection down with it. 2.6's "an observation that fails
 * or degrades yields an unavailable disclosure" describes the designed path, and row 18 contrasts
 * available with unavailable - the disclosed value, not an exception. The exception path is
 * recorded as an open observation rather than tested here.
 */
import { describe, it, after } from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import { rm } from "node:fs/promises"

import { createChatMessageTransformHandler } from "../lib/hooks.js"
import { createSessionState } from "../lib/state/state.js"
import { __setPhysicalWriteForTests } from "../lib/state/persistence.js"
import { insertManagementContext } from "../lib/messages/inject.js"
import { buildTopologyView } from "../lib/messages/topology-adapter.js"
import { buildManagementActiveView } from "../lib/messages/target-classification.js"
import { countTokens } from "../lib/token-utils.js"

const HERE = dirname(fileURLToPath(import.meta.url))
const SES = "ses_obsavail0000000000000000000000"
const PROVIDER = "test-provider"
const MODEL = "test-model"
const READ_CALL = "toolu_availread1"

interface ModelName {
    readonly providerId: string
    readonly modelId: string
}
/** The model the CURRENT request runs on. Identical in both arms, deliberately. */
const CURRENT_REQUEST: ModelName = { providerId: PROVIDER, modelId: MODEL }
/** A completed reading from a DIFFERENT model - the mid-session switch. */
const FOREIGN_READING: ModelName = { providerId: "other-provider", modelId: "other-model" }

const TEST_XDG = join(HERE, ".tmp-observation-availability")
process.env.XDG_DATA_HOME = TEST_XDG
__setPhysicalWriteForTests(async () => {})
after(async () => {
    __setPhysicalWriteForTests(null)
    await rm(TEST_XDG, { recursive: true, force: true })
})

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
    saveContext() {},
}

function clientWith(contextLimit: number, messages: any[]): any {
    return {
        config: {
            providers: async () => ({
                data: {
                    providers: [
                        {
                            id: PROVIDER,
                            models: { [MODEL]: { limit: { context: contextLimit, output: 8_000 } } },
                        },
                    ],
                },
                request: {},
                response: {},
            }),
        },
        session: {
            messages: async () => ({ data: messages }),
        },
    }
}

function config(): any {
    return {
        compactionAuto: false,
        compactionReserved: 2_000,
        snapshots: "off",
        contextAwareness: {
            enabled: true,
            mode: "optimize",
            thresholds: { advisory: 0, managementPhase: 90, critical: 94 },
            accumulationInterval: { cyclic: 0, optimize: 175_000 },
            assessmentStepLimit: 6,
            hardFloor: { enabled: true, retentionPct: 0.5 },
            promotion: { enabled: true },
            reset: { enabled: true, cyclicTriggerCount: 4 },
            sunsetSteps: 6,
            stepProtection: 0,
            modeAutoThreshold: 300_000,
            modelModes: {},
            agentModes: {},
            agentOverrides: {},
            disabledAgents: [],
            statusInjection: "event-gated",
            positionHints: true,
            topologyAtCheckpoint: false,
            overflowProtection: {
                enabled: true,
                safetyMargin: 2_000,
                operationalRoom: 4_000,
                deprioritizeBelowTokens: 100,
                maxWithheldOutputs: 16,
                reRunSafeTools: ["read", "grep", "glob", "list"],
                excludedTools: [],
            },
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
    }
}

function managementState(limit: number): any {
    const s: any = createSessionState()
    s.sessionId = SES
    s.agentName = "test-agent"
    s.modelId = "enrollment-model"
    s.enrolledContextAwareness = Object.freeze({
        configuredMode: "optimize",
        modeSource: "global",
        thresholds: Object.freeze({ advisory: 0, managementPhase: 90, critical: 94 }),
        accumulationInterval: Object.freeze({ cyclic: 0, optimize: 175_000 }),
    })
    s.contextAwareness.activated = true
    s.contextAwareness.managementPhaseActive = true
    s.contextAwareness.managementPhaseShown = true
    s.resolvedMode = "optimize"
    s.phaseReason = "agent-initiated"
    s.modelContextLimit = limit
    s.modelInputLimit = limit
    s.contextAwareness.usableCapacity = Math.floor(limit * 0.955)
    s.contextAwareness.lastTokenCount = 40_000
    s.contextAwareness.lastUsagePct = 93
    s.modelLimitsFor = { providerId: PROVIDER, modelId: MODEL, apiModelId: null }
    return s
}

let seq = 0
const pid = () => `prt_avail${String(++seq).padStart(19, "0")}`

/**
 * The transcript ends mid-tool-call, and that is load-bearing for the same reason it is in
 * `cp047-closing-transform-topology.test.ts`: a trailing plain-text assistant with `finish: "stop"`
 * is a genuine turn boundary, Tier 2 closes the phase, and a closed phase suppresses the whole
 * management carrier - which would make every arm here vacuous for the wrong reason.
 */
function conversation(reading: ModelName = CURRENT_REQUEST): any[] {
    return [
        {
            info: {
                id: "u1",
                sessionID: SES,
                role: "user",
                time: { created: 1 },
                agent: "test-agent",
                // The CURRENT REQUEST, always. `getCurrentParams` reads it, and
                // `hydrateCurrentModelLimits` turns it into `modelLimitsFor` and the context
                // limit - so holding it fixed is what keeps the figure's denominator, and every
                // other carrier input, identical across the arms.
                model: { providerID: CURRENT_REQUEST.providerId, modelID: CURRENT_REQUEST.modelId },
            },
            parts: [{ id: pid(), type: "text", text: "OPENING INSTRUCTION ".repeat(40) }],
        },
        {
            info: {
                id: "a1",
                sessionID: SES,
                role: "assistant",
                // The ACCEPTED READING. `selectProviderReading` picks this completed assistant,
                // and the transform re-derives `ordinaryReadingIdentity` from it every accounting
                // step - which is precisely why the divergence has to be stated HERE rather than
                // seeded onto state.
                providerID: reading.providerId,
                modelID: reading.modelId,
                time: { created: 2, completed: 3 },
                finish: "stop",
                tokens: {
                    input: 30_000,
                    output: 500,
                    reasoning: 0,
                    cache: { read: 0, write: 1_000 },
                },
            },
            parts: [
                { id: pid(), type: "step-start", messageID: "a1", sessionID: SES },
                {
                    id: pid(),
                    type: "tool",
                    tool: "read",
                    callID: READ_CALL,
                    messageID: "a1",
                    sessionID: SES,
                    state: {
                        status: "completed",
                        input: { filePath: "/tmp/example.ts" },
                        output: "FILE CONTENT ".repeat(600),
                    },
                },
                { id: pid(), type: "step-finish", messageID: "a1", sessionID: SES },
            ],
        },
    ]
}

function emittedText(messages: any[]): string {
    let out = ""
    for (const m of messages) {
        for (const p of m.parts || []) {
            if (typeof p.text === "string") out += "\n" + p.text
            if (p.state && typeof p.state.output === "string") out += "\n" + p.state.output
        }
    }
    return out
}

/**
 * ICM's OWN emitted text - the messages it appended, and nothing the fixture authored.
 *
 * Not cosmetic. The fixture pads its messages so the census has real mass to band, so an assertion
 * against the whole transcript dumps tens of kilobytes of `FILE CONTENT` around the one line in
 * question whenever it fails, which is exactly when the output needs to be readable. Diffing the
 * message set by id is exact and relies on no marker or convention.
 *
 * It also sharpens what the assertions below MEAN: the row's claim is about what ICM emits, not
 * about what the transcript happens to contain.
 */
function icmEmitted(originalIds: Set<string>, messages: any[]): string {
    return emittedText(messages.filter((m: any) => !originalIds.has(m.info.id)))
}

const TOPOLOGY = /<context-topology>[\s\S]*?<\/context-topology>/
const UNAVAILABLE_BLOCK = /^<context-topology>unavailable \(([^)]*)\)<\/context-topology>$/
const BAND_ROW = /^\d \(\d+-\d+%\)/m
const FIGURE = /\[context: [^\]]*tokens[^\]]*\]/
/**
 * DELIBERATELY DASH-FREE. `buildQueueStatusLine` (inject.ts:736) separates the two clauses with an
 * EM DASH (U+2014), which renders in tool output as something a reader transcribes as an ASCII
 * hyphen. The first draft of this file did exactly that and the assertion failed against correct
 * product text. Anchoring on the two ends and skipping the separator removes the whole class.
 */
const QUEUE_LINE = /Queued: \d+ operations \(~[^)]*planned\)[\s\S]{0,4}execute-management applies/
const ALL_QUEUED =
    /All tool outputs and Task callback regions currently eligible for extract-distill or prune are queued\./

/**
 * Seed a real staged prune covering the transcript's one eligible output.
 *
 * BOTH the queue line and the all-queued footer need this, and they need it in DIFFERENT domains:
 * `buildQueueStatusLine` reads `stagedOps` through `stagedTotals`, while the population walk asks
 * `stagedPrimaryTargets.has(callID)` (inject.ts:719). Seeding only one of the two would leave a
 * member silently absent and an arm passing for the wrong reason.
 */
function seedQueue(s: any): void {
    s.stagedOps.push({
        tool: "prune",
        seq: 1,
        callIDs: [READ_CALL],
        plannedDelta: 1_500,
        counterEpoch: s.ordinaryCounterEpoch,
    })
    s.stagedPrimaryTargets.add(READ_CALL)
}

interface Arm {
    text: string
    block: string | undefined
    state: any
}

async function runTransform(
    seed?: (s: any) => void,
    reading: ModelName = CURRENT_REQUEST,
): Promise<Arm> {
    const limit = 1_000_000
    const s = managementState(limit)
    if (seed) seed(s)
    const messages = conversation(reading)
    // Captured BEFORE the handler runs: `output.messages` is the same array instance, so ICM's
    // appends mutate `messages` in place and a post-hoc diff would find nothing.
    const originalIds = new Set<string>(messages.map((m: any) => m.info.id))
    const handler = createChatMessageTransformHandler(
        clientWith(limit, messages),
        new Map([[SES, s]]),
        noopLogger,
        config(),
    )
    const output: any = { messages }
    await handler({}, output)
    const text = icmEmitted(originalIds, output.messages)
    return { text, block: text.match(TOPOLOGY)?.[0], state: s }
}

/**
 * The two arms. Identical seeds; the ONLY difference is the model the accepted reading names.
 *
 * `seedQueue` is applied in both, because the queue line and the all-queued footer are two of the
 * three members the row asserts render. Without it two of the three assertions would be vacuous.
 */
const available = (extra?: (s: any) => void) =>
    runTransform((s) => {
        seedQueue(s)
        extra?.(s)
    }, CURRENT_REQUEST)

const unavailable = (extra?: (s: any) => void) =>
    runTransform((s) => {
        seedQueue(s)
        extra?.(s)
    }, FOREIGN_READING)

describe("CP-ctx-047 row 18 - the fixture genuinely varies observation availability", () => {
    it("FIXTURE GUARD: the available arm renders a real grid", async () => {
        const arm = await available()

        assert.ok(arm.block, "no topology block at all - the arm is inert, not available")
        // Anchored, not a substring: `unavailable (` legitimately appears in the `fixed` line of a
        // perfectly healthy grid, so an unanchored check would fire on success.
        assert.ok(
            !arm.block.startsWith("<context-topology>unavailable ("),
            `FIXTURE CANNOT EXPRESS THE DIFFERENCE: the available arm is unavailable:\n${arm.block}`,
        )
        assert.match(
            arm.block,
            BAND_ROW,
            "FIXTURE CANNOT EXPRESS THE DIFFERENCE: expected at least one band row",
        )
    })

    it("FIXTURE GUARD: the unavailable arm renders the compact disclosure, with a cause", async () => {
        const arm = await unavailable()

        assert.ok(arm.block, "the map's absence must be DISCLOSED, never silent (3.1, 2.6)")
        const match = arm.block.match(UNAVAILABLE_BLOCK)
        assert.ok(
            match,
            `FIXTURE CANNOT EXPRESS THE DIFFERENCE: expected the compact template, got:\n${arm.block}`,
        )
        // Naming the cause pins WHICH producer this arm exercises. A different cause would still
        // satisfy the template but would mean the lever moved, and the group's reasoning about
        // input independence is written against this one.
        assert.equal(
            match[1],
            "current request does not match the accepted reading",
            "the lever must be the request/reading mismatch, not some other unavailability",
        )
        assert.doesNotMatch(arm.block, BAND_ROW, "an unavailable observation renders no grid")
    })

    it("FIXTURE GUARD: the two arms differ ONLY in the accepted reading", async () => {
        const a = await available()
        const u = await unavailable()

        // Everything the three carrier members read must be equal across the arms, or an
        // invariance assertion below could be satisfied by an input difference rather than by
        // independence. Measured rather than assumed.
        assert.equal(
            a.state.contextAwareness.lastTokenCount,
            u.state.contextAwareness.lastTokenCount,
            "the figure's count must not vary with the counter decision",
        )
        assert.equal(a.state.contextAwareness.lastUsagePct, u.state.contextAwareness.lastUsagePct)
        assert.equal(a.state.stagedOps.length, u.state.stagedOps.length)
        assert.equal(
            a.state.toolParameters.has(READ_CALL),
            u.state.toolParameters.has(READ_CALL),
            "the footer's population source must be identical across the arms",
        )
        assert.equal(
            a.state.toolParameters.has(READ_CALL),
            true,
            "FIXTURE GUARD: the transform must admit the read output, or the footer has no population",
        )
        // And the field that SHOULD differ, differs - measured on the state the TRANSFORM derived,
        // not on what the fixture seeded. That distinction is the whole lesson of the first failed
        // lever: seeded counter state is repaired before the observation runs, so only a reading
        // the transform itself derives proves the arms diverged.
        assert.equal(
            a.state.ordinaryReadingIdentity?.providerId,
            PROVIDER,
            "the available arm's derived reading must name the current request's provider",
        )
        assert.equal(
            u.state.ordinaryReadingIdentity?.providerId,
            FOREIGN_READING.providerId,
            "the unavailable arm's derived reading must name the foreign provider",
        )
        assert.deepEqual(
            a.state.modelLimitsFor,
            u.state.modelLimitsFor,
            "the CURRENT request must be identical across the arms - only the reading moved",
        )
        assert.notEqual(
            a.block,
            u.block,
            "the arms must differ in the map, or the pair tests nothing",
        )
    })
})

describe("CP-ctx-047 row 18 - map failure suppresses nothing else", () => {
    it("the context figure renders in BOTH arms", async () => {
        const a = await available()
        const u = await unavailable()

        assert.match(a.text, FIGURE, "control: the figure renders beside a healthy map")
        assert.match(
            u.text,
            FIGURE,
            "2.7: diagnostic unavailability never suppresses the independent status figure",
        )
    })

    it("NO queue-status line renders in either arm (BLOCK 22)", async () => {
        const a = await available()
        const u = await unavailable()

        // CP-ctx-060 BLOCK 22 — the line is deleted entire, so this test's former subject (it
        // renders in BOTH arms, because the carrier is independent of map health) has no subject
        // left. The underlying §2.7 property — diagnostic unavailability suppresses nothing that
        // does not depend on it — is still asserted by the FIGURE and starvation-footer tests
        // either side of this one, on parts that survive.
        assert.doesNotMatch(a.text, QUEUE_LINE, "no queue line beside a healthy map")
        assert.doesNotMatch(u.text, QUEUE_LINE, "nor beside an unavailable one")
        // Paired positives, so neither negative can pass on a carrier that stopped rendering.
        assert.match(a.text, FIGURE, "the carrier still renders in the available arm")
        assert.match(u.text, FIGURE, "and in the unavailable arm")
    })

    it("the starvation footer renders in BOTH arms", async () => {
        const a = await available()
        const u = await unavailable()

        assert.match(a.text, ALL_QUEUED, "control: the footer renders beside a healthy map")
        assert.match(
            u.text,
            ALL_QUEUED,
            "3.4: the map's absence licenses nothing and blocks nothing",
        )
    })

    it("all three render TOGETHER in the unavailable arm, in 3.3's carrier order", async () => {
        const u = await unavailable()

        // Presence one-by-one above; ORDER here. A coupling that dropped the block and shuffled the
        // rest would satisfy three separate presence assertions and still be wrong.
        // CP-ctx-060 BLOCK 22 removes the queue line from this order, leaving THREE members. The
        // ordering property itself is unchanged and still load-bearing: preserving §3.3's relative
        // order among the surviving parts is exactly what the deletion had to get right, and a
        // coupling that dropped the block and shuffled the rest would still fail here.
        const figure = u.text.search(FIGURE)
        const block = u.text.search(TOPOLOGY)
        const footer = u.text.search(ALL_QUEUED)
        assert.ok(figure >= 0 && block >= 0 && footer >= 0, "all three must be present")
        assert.ok(
            figure < block && block < footer,
            `3.3 order broken under an unavailable map: figure=${figure} block=${block} footer=${footer}`,
        )
        assert.doesNotMatch(u.text, QUEUE_LINE, "and the removed member left no trace in the order")
    })
})

describe("CP-ctx-047 row 18 - NEGATIVE CONTROLS: each member renders on its OWN inputs", () => {
    it("with no queue, the queue line is absent in BOTH arms", async () => {
        // 3.4 says the members render "whenever THEIR OWN inputs are available". Without this
        // control, an implementation that emitted the queue line unconditionally would satisfy
        // "renders in both" while saying something false.
        const a = await runTransform(undefined, CURRENT_REQUEST)
        const u = await runTransform(undefined, FOREIGN_READING)

        assert.equal(a.state.stagedOps.length, 0, "FIXTURE GUARD: no queue in the control arm")
        assert.equal(u.state.stagedOps.length, 0, "FIXTURE GUARD: no queue in the unavailable arm")
        // Without this the control could pass while comparing two AVAILABLE arms, establishing
        // nothing about the unavailable case it claims to cover.
        assert.match(
            u.block ?? "",
            UNAVAILABLE_BLOCK,
            "FIXTURE GUARD: the second arm must genuinely be unavailable",
        )
        assert.doesNotMatch(a.text, QUEUE_LINE, "no queue, no queue line")
        assert.doesNotMatch(u.text, QUEUE_LINE, "and an unavailable map does not manufacture one")
        // The figure has its own inputs and they ARE available, so it must still be there - which
        // is what keeps this control from passing against a build that emits nothing at all.
        assert.match(u.text, FIGURE, "the figure is unaffected by the absent queue")
    })

    it("with an eligible target that is NOT queued, the footer is absent in BOTH arms", async () => {
        // The ordinary case: some eligible, not all queued, which 3.5 says needs no footer. The
        // conjugate of the all-queued assertions above, and the reason those cannot be satisfied by
        // a footer that always fires.
        const elsewhere = (s: any) => {
            s.stagedOps.push({
                tool: "prune",
                seq: 1,
                callIDs: ["toolu_elsewhere1"],
                plannedDelta: 10,
                counterEpoch: s.ordinaryCounterEpoch,
            })
        }
        const a = await runTransform(elsewhere, CURRENT_REQUEST)
        const u = await runTransform(elsewhere, FOREIGN_READING)

        assert.match(
            u.block ?? "",
            UNAVAILABLE_BLOCK,
            "FIXTURE GUARD: the second arm must genuinely be unavailable",
        )
        assert.equal(
            a.state.stagedPrimaryTargets.has(READ_CALL),
            false,
            "FIXTURE GUARD: the eligible output must be UNqueued for this control to mean anything",
        )
        assert.doesNotMatch(a.text, ALL_QUEUED, "an unqueued eligible target defeats the claim")
        assert.doesNotMatch(u.text, ALL_QUEUED, "and an unavailable map does not manufacture it")
        // CP-ctx-060 BLOCK 22 — the queue line no longer exists to serve as the carrier-integrity
        // control this pairing needs. The FIGURE takes that role, and is a better one: it is
        // independent of BOTH the map's health and the queue, so its presence is what makes the
        // ALL_QUEUED absence above attributable to COVERAGE rather than to the whole carrier
        // having gone.
        assert.match(a.text, FIGURE, "the carrier is intact on the available arm")
        assert.match(u.text, FIGURE, "and on the unavailable arm")
        assert.doesNotMatch(a.text, QUEUE_LINE, "and no queue line survives on either")
        assert.doesNotMatch(u.text, QUEUE_LINE)
    })
})

/**
 * THE SECOND PRODUCER.
 *
 * Everything above reaches unavailability through the counter decision, because that is the only
 * cause the real transform can produce. Row 18 contrasts availability, not one cause of its
 * absence, so this group drives the adapter directly to reach `census walk incomplete`
 * (topology-observation.ts:44, from `censusComposition`'s `incomplete` set when a class was not
 * walked) and asserts the same invariance through real injection.
 *
 * The seam is the transform's own: `hooks.ts:2294` calls `buildTopologyView` and hands
 * `topologyView.block` to `insertManagementContext` at :2334. This group calls the same two
 * functions in the same order against one state object.
 */
const adapterInputFor = (state: any, messages: any[], walkCallbacks: boolean): any => ({
    state,
    presented: messages,
    raw: messages,
    activeTable: buildManagementActiveView(state, messages, [READ_CALL]),
    activeBlocks: new Map(),
    // ABSENT means "this class was not walked" and joins `incomplete`; an empty array means
    // "walked, none found". That distinction is the whole lever here (2.6).
    callbacks: walkCallbacks ? [] : undefined,
    regionActive: new Map(),
    enabled: { prune: true, distill: true },
    protectedTools: ["task", "write", "edit", "question"],
    countText: countTokens,
    toolStepByPart: new Map(),
    omitBodyProtected: false,
})

function directArm(walkCallbacks: boolean): { text: string; block: string } {
    const s = managementState(1_000_000)
    s.contextAwareness.lastTokenCountProvenance = "measured"
    s.managementListInitialized = true
    const messages = conversation()
    s.toolParameters.set(READ_CALL, {
        tool: "read",
        parameters: { filePath: "/tmp/example.ts" },
        step: 0,
        tokenCount: 100,
    })
    s.toolIdList.push(READ_CALL)
    messages.forEach((m, i) => {
        const ref = `msg${String(i).padStart(4, "0")}`
        s.messageRefs.byRef.set(ref, m.info.id)
        s.messageRefs.byRawId.set(m.info.id, ref)
    })
    seedQueue(s)

    const block = buildTopologyView(adapterInputFor(s, messages, walkCallbacks)).block
    const copy = [...messages]
    const originalIds = new Set<string>(copy.map((m: any) => m.info.id))
    insertManagementContext(
        s,
        config(),
        noopLogger,
        copy,
        undefined,
        false,
        buildManagementActiveView(s, copy, [READ_CALL]),
        block,
    )
    return { text: icmEmitted(originalIds, copy), block }
}

describe("CP-ctx-047 row 18 - the invariance holds for a SECOND unavailability producer", () => {
    it("FIXTURE GUARD: an unwalked callback class makes the census incomplete", () => {
        const walked = directArm(true)
        const unwalked = directArm(false)

        assert.ok(
            !walked.block.startsWith("<context-topology>unavailable ("),
            `FIXTURE CANNOT EXPRESS THE DIFFERENCE: the walked arm is unavailable:\n${walked.block}`,
        )
        assert.equal(
            unwalked.block,
            "<context-topology>unavailable (census walk incomplete)</context-topology>",
            "the unwalked arm must reach the census gate, not the counter gate",
        )
    })

    it("figure and footer render under a census-incomplete map too", () => {
        const unwalked = directArm(false)

        assert.match(unwalked.text, FIGURE, "the figure is independent of the census gate as well")
        assert.match(unwalked.text, ALL_QUEUED, "as is the body-target footer")
        assert.doesNotMatch(unwalked.text, QUEUE_LINE, "the queue line is gone (BLOCK 22)")
    })
})

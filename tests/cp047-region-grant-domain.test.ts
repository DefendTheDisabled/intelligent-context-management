/**
 * CP-ctx-047 audit S2 - THE REGION GRANT DOMAIN, DRIVEN BY THE REAL PRODUCERS.
 *
 * WHY THIS FILE EXISTS RATHER THAN MORE CASES IN `cp047-body-protected.test.ts`. That file feeds
 * `bodyProtectedUnits` hand-built units and a hand-built admission, so both region identities are
 * whatever the test types. Its previous fixture typed ONE literal for both, which is precisely why
 * a broken relation stayed green for the life of the overlay: the module asked the grant store in
 * the census domain, the fixture answered in the census domain, and they agreed. Component tests
 * can pin the arm's LOGIC; only the producers can pin the JOIN.
 *
 * So every identity here is minted by the code that mints it in production:
 *   - `classifyAsyncCallbacks` over captured host bytes produces the classification,
 *   - `callbackVerdictsFrom` derives the census key (`asyncRegionKey`) from the witness,
 *   - `regionGrantKey` derives the grant key from the SAME three fields,
 *   - `materializeRegionAt` supplies the region form, exactly as `hooks.ts` builds its map.
 *
 * THE THREE-WAY DISCRIMINATION is the point. A grant in the grant domain must take effect; a grant
 * in the census domain must NOT, because `promotedCallIds` never holds that form and a consumer
 * that accepted it would be papering over the conversion. A two-way test (grant vs no grant) would
 * pass even if the adapter handed `promotedCallIds` through unconverted - the exact defect.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

import { createTestSessionState as createRawSessionState } from "./ordinary-epoch-fixture.js"
import { buildTopologyBlock, callbackVerdictsFrom } from "../lib/messages/topology-adapter.js"
import {
    buildAsyncRegionContext,
    materializeRegionAt,
} from "../lib/messages/target-classification.js"
import { classifyAsyncCallbacks } from "../lib/messages/async-task-return.js"
import { regionGrantKey } from "../lib/messages/utils.js"
import { stepChronology } from "../lib/state/utils.js"
import { LEGACY_MANAGED_PROTECTION } from "./legacy-protection-fixture.js"

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURE = JSON.parse(
    readFileSync(join(HERE, "fixtures", "opencode-task-return-envelopes.json"), "utf8"),
)
const CHILD: string = FIXTURE.childSessionId
const PARENT = "ses_parent00000000000000000000000000"

const bytes = (name: string): string => {
    const found = FIXTURE.cases.find((c: any) => c.name === name)
    assert.ok(found, `fixture case "${name}" is missing - regenerate the capture`)
    return found.text
}

let seq = 0
const partId = () => `prt_grantdomain${String(++seq).padStart(16, "0")}`

const humanMessage = (text: string): any => ({
    info: {
        id: `msg_user${String(++seq).padStart(21, "0")}`,
        role: "user",
        sessionID: PARENT,
        agent: "build",
        model: { providerID: "anthropic", modelID: "claude-opus-5" },
        time: { created: 1_756_000_000_000 },
    },
    parts: [{ id: partId(), type: "text", text }],
})

const taskStartMessage = (): any => ({
    info: {
        id: `msg_assistant${String(++seq).padStart(17, "0")}`,
        role: "assistant",
        sessionID: PARENT,
        time: { created: 1_756_000_050_000 },
    },
    parts: [
        { id: partId(), type: "step-start" },
        {
            id: partId(),
            type: "tool",
            tool: "task",
            callID: `toolu_start${++seq}`,
            state: {
                status: "completed",
                input: { description: "run the analysis" },
                metadata: {
                    background: true,
                    sessionId: CHILD,
                    jobId: CHILD,
                    parentSessionId: PARENT,
                },
                output: bytes("running.started"),
            },
        },
    ],
})

const callbackMessage = (text: string): any => ({
    info: {
        id: `msg_callback${String(++seq).padStart(18, "0")}`,
        role: "user",
        sessionID: PARENT,
        agent: "build",
        model: { providerID: "anthropic", modelID: "claude-opus-5" },
        time: { created: 1_756_000_100_000 },
    },
    parts: [{ id: partId(), type: "text", synthetic: true, text }],
})

const trailingAssistant = (): any => ({
    info: {
        id: `msg_tail${String(++seq).padStart(21, "0")}`,
        role: "assistant",
        sessionID: PARENT,
        time: { created: 1_756_000_150_000 },
    },
    parts: [
        { id: partId(), type: "step-start" },
        { id: partId(), type: "text", text: "TAIL REPLY" },
    ],
})

/** `state.sessionId` MUST equal the messages' `sessionID`, or every region resolves missing-target. */
function scene() {
    const messages = [
        humanMessage("THE ACTUAL INSTRUCTION"),
        taskStartMessage(),
        callbackMessage(bytes("completed.evidence_line")),
        trailingAssistant(),
    ]
    const state: any = createRawSessionState()
    state.sessionId = PARENT
    state.agentName = "test-agent"
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.managementPhaseShown = true
    state.phaseReason = "assessment"
    state.modelContextLimit = 1_000_000
    state.contextAwareness.usableCapacity = 1_000_000
    state.contextAwareness.lastTokenCount = 950_000
    state.contextAwareness.lastUsagePct = 95
    state.resolvedMode = "optimize"
    // MUST match the shared fixture's accepted reading, or `decideObservationCounter` returns
    // `unavailable (current request does not match the accepted reading)` and the block carries no
    // body-protected column at all - which would make every grant comparison below trivially equal.
    // The POSITIVE CONTROL exists because that failure is silent and reads like a passing test.
    state.modelLimitsFor = {
        providerId: "unknown-provider",
        modelId: "unknown-model",
        apiModelId: null,
    }
    messages.forEach((m, i) => {
        const ref = `msg${String(i).padStart(4, "0")}`
        state.messageRefs.byRef.set(ref, m.info.id)
        state.messageRefs.byRawId.set(m.info.id, ref)
    })
    state.currentStep = stepChronology(state, messages, new Set<string>()).total
    return { messages, state }
}

/** Exactly how `hooks.ts` builds its map: materialize fresh, key on `resolution.key`. */
function regionActiveFor(state: any, messages: any[]): Map<string, any> {
    const context = buildAsyncRegionContext(state, messages, classifyAsyncCallbacks(messages))
    const map = new Map<string, any>()
    for (const [rawMessageId, outcome] of context.classifications) {
        if (outcome.kind !== "classified") continue
        const { resolution, active } = materializeRegionAt(
            context,
            rawMessageId,
            outcome.value.regionTag,
            `${rawMessageId}:${outcome.value.regionTag}`,
        )
        if (resolution.kind === "absent") continue
        map.set(resolution.key, active)
    }
    return map
}

describe("CP-ctx-047 S2: region grants convert at the adapter boundary", () => {
    const s = scene()
    const classifications = classifyAsyncCallbacks(s.messages)
    const verdicts = callbackVerdictsFrom(classifications)
    const regionActive = regionActiveFor(s.state, s.messages)

    it("FIXTURE GUARD - the producers really do yield one classified region here", () => {
        assert.equal(verdicts.length, 1, "this scene must classify exactly one callback region")
        assert.ok(regionActive.size > 0, "the region must materialize, or the renders prove nothing")
    })

    const v = verdicts[0]
    const CENSUS_KEY = v.regionKey
    const GRANT_KEY = regionGrantKey(v.messageId, v.partId, v.regionTag)

    it("the verdict carries the TAG, not only the census key (B1's discard, re-guarded)", () => {
        // `callbackVerdictsFrom` derives both identities from the witness and used to drop the tag,
        // which is what left no caller able to convert. Without this field the grant key below
        // cannot be minted at all.
        assert.equal(typeof v.regionTag, "string")
        assert.ok(v.regionTag.length > 0)
    })

    it("the two identities are different strings, and the map is keyed by the CENSUS one", () => {
        assert.notEqual(CENSUS_KEY, GRANT_KEY)
        assert.equal(GRANT_KEY.startsWith("region:"), true)
        assert.equal(regionActive.has(CENSUS_KEY), true)
        assert.equal(regionActive.has(GRANT_KEY), false)
    })

    const render = (promoted: readonly string[]): string => {
        s.state.promotedCallIds = new Set(promoted)
        s.state.allPromoted = false
        return buildTopologyBlock({
            state: s.state,
            presented: s.messages,
            raw: s.messages,
            activeTable: new Map() as any,
            activeBlocks: new Map() as any,
            callbacks: verdicts,
            regionActive,
            enabled: { prune: true, distill: true },
            protectedTools: ["task"],
            ...LEGACY_MANAGED_PROTECTION,
            countText: (t: string) => Math.ceil(t.length / 4),
        })
    }

    /**
     * The body-protected cell of every band row, in order.
     *
     * Asserting on these rather than on whole-block string equality is what makes the two grant
     * cases say something: an inequality proves only that SOMETHING moved, while a cell of `—`
     * versus a figure names exactly which claim changed.
     */
    const bodyProtectedCells = (block: string): string[] =>
        block
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => /^\d \(\d+-\d+%\)/.test(line))
            .map((line) => line.split("\u2502").pop()!.trim())

    it("POSITIVE CONTROL - a real grid renders and the region lands in the column", () => {
        // Without this the comparisons below could agree for the wrong reason: an `unavailable`
        // observation carries no body-protected column, so every grant would look identical and
        // the discrimination would be vacuous.
        //
        // THE PREDICATE IS ANCHORED ON PURPOSE. A healthy render legitimately contains the words
        // "unavailable (" in its `fixed` line ("no provider reading in this session"), so a bare
        // substring test reports a false positive on a perfectly good grid - which is exactly what
        // it did when first written. Only the WHOLE-OBSERVATION form starts this way.
        const block = render([])
        assert.equal(
            block.includes("<context-topology>unavailable ("),
            false,
            `expected a rendered grid, got:\n${block}`,
        )
        assert.equal(block.includes("body-protected"), true)
        const cells = bodyProtectedCells(block)
        assert.ok(cells.length > 0, `no band rows parsed from:\n${block}`)
        assert.ok(
            cells.some((c) => c !== "\u2014"),
            `expected the unpromoted region to be counted somewhere, got cells [${cells.join(", ")}]`,
        )
    })

    it("a grant in the GRANT-KEY domain takes effect - the conversion is wired", () => {
        const granted = bodyProtectedCells(render([GRANT_KEY]))
        const ungranted = bodyProtectedCells(render([]))
        assert.notDeepEqual(
            granted,
            ungranted,
            "promoting the region must change the observation; identical cells mean the adapter " +
                "never converted the grant key into the census domain",
        )
        // Named exactly: the promoted region leaves the column entirely.
        assert.deepEqual(
            granted.filter((c) => c !== "\u2014"),
            [],
            `a promoted region must not be reported body-protected, got [${granted.join(", ")}]`,
        )
        assert.ok(ungranted.some((c) => c !== "\u2014"))
    })

    it("a grant in the CENSUS domain does NOTHING - promotedCallIds never holds that form", () => {
        // The discriminating case. A two-way test passes even if the adapter hands
        // `promotedCallIds` straight through unconverted; this one does not.
        assert.equal(
            render([CENSUS_KEY]),
            render([]),
            "a census-domain key must not satisfy the grant relation - accepting it would mean " +
                "the overlay is reading the raw grant set rather than the converted scope",
        )
    })

    it("allPromoted satisfies the relation without any key at all", () => {
        s.state.promotedCallIds = new Set<string>()
        s.state.allPromoted = true
        const promotedAll = buildTopologyBlock({
            state: s.state,
            presented: s.messages,
            raw: s.messages,
            activeTable: new Map() as any,
            activeBlocks: new Map() as any,
            callbacks: verdicts,
            regionActive,
            enabled: { prune: true, distill: true },
            protectedTools: ["task"],
            ...LEGACY_MANAGED_PROTECTION,
            countText: (t: string) => Math.ceil(t.length / 4),
        })
        s.state.allPromoted = false
        assert.equal(promotedAll, render([GRANT_KEY]))
    })
})

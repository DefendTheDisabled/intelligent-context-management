/**
 * CP-ctx-047 audit B1 — the adapter boundary, driven from the REAL producer.
 *
 * THE DEFECT. `callbackVerdictsFrom` took `ReadonlyMap<string, any>` and destructured
 * `messageId` / `partId` / `regionKey` straight off the outcome. `classifyAsyncTaskReturnPart`
 * nests them — identity on `witness`, region and state on `value` — so all three read `undefined`,
 * the arity guard skipped EVERY genuine classification, and the adapter supplied `callbacks: []`.
 * An empty array is not a shrug: §2.6 makes it "walked, none found", a complete known zero. Real
 * callback mass was therefore reported as prose, with its managed attribution gone, and nothing
 * said so.
 *
 * WHY THE OLD TEST COULD NOT SEE IT. It hand-built `{kind:"classified", messageId, partId,
 * regionKey, …}` — precisely the flattened object the implementation expected — through a
 * `Map<string, any>`. `any` on both sides meant the compiler checked nothing, and the fixture
 * asserted a contract the producer never signed, including a `regionKey` field the real
 * classification has no equivalent of. The auditor's standing warning applies exactly here:
 * *"merely adding more mutations to the present fixtures will preserve several of the wrong
 * contracts."* A mutation over a hand-built input tests the hand.
 *
 * SO THIS FILE DRIVES `classifyAsyncCallbacks` OVER CAPTURED HOST BYTES.
 * `tests/fixtures/opencode-task-return-envelopes.json` is real output of OpenCode's own
 * `task-return.ts` render path, not transcribed from the CP — its provenance note records why:
 * *"a template-vs-template comparison passes while both are wrong together, which is how the
 * pre-Revision-8 classifier came to match nothing."* That is this defect's ancestor.
 *
 * WHAT THE REPAIR RESTS ON. Typing the parameter `AsyncCallbackClassificationMap` makes the
 * flattened read unwritable rather than merely wrong — the same move that removed the array
 * parameter from `formatPositionHint`. The type is the guard; these tests prove the type is
 * pointed at the real thing.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

import { classifyAsyncCallbacks, asyncRegionKey } from "../lib/messages/async-task-return.js"
import { callbackVerdictsFrom } from "../lib/messages/topology-adapter.js"
import { censusComposition } from "../lib/messages/context-observation.js"
import { regionGrantKey } from "../lib/messages/utils.js"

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
const partId = () => `prt_verdict${String(++seq).padStart(20, "0")}`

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

/** A classifying scene: the source Task is present, so correlation can pair the callback. */
function pairedScene(caseName = "completed.plain") {
    const messages = [humanMessage("THE ACTUAL INSTRUCTION"), taskStartMessage(), callbackMessage(bytes(caseName))]
    return { messages, callback: messages[2] }
}

/**
 * THE CONFUSABLE COUNTERPART. Byte-identical callback text, no source Task — so correlation finds
 * no derived pairing and the outcome is `not-classified`. It reads exactly like the positive to
 * anything that only checks "is there an entry for this message", which is what makes it the
 * control: a `callbackVerdictsFrom` that emitted a verdict per map entry, or that fell back to a
 * flat read, would pass the positive and fail here.
 */
function unpairedScene(caseName = "completed.plain") {
    const messages = [humanMessage("THE ACTUAL INSTRUCTION"), callbackMessage(bytes(caseName))]
    return { messages, callback: messages[1] }
}

describe("CP-ctx-047 B1 — real classifications survive the adapter boundary", () => {
    it("FIXTURE GUARD: the producer genuinely classifies this scene", () => {
        const { messages, callback } = pairedScene()
        const map = classifyAsyncCallbacks(messages)
        const outcome: any = map.get(callback.info.id)
        assert.ok(outcome, "no outcome for the callback message - the scene never reached step 1")
        assert.equal(
            outcome.kind,
            "classified",
            `the producer declined this scene (${outcome.reason ?? "no reason"}); every assertion ` +
                "below would then be vacuously true of a fixture that classifies nothing",
        )
        // The nested shape IS the defect's cause, so pin it: a producer that flattened these would
        // make the repair unnecessary and this file misleading.
        assert.ok(outcome.witness?.parentMessageId, "identity must live on `witness`")
        assert.ok(outcome.value?.regionTag, "region must live on `value`")
        assert.equal((outcome as any).messageId, undefined, "the flat field must NOT exist")
        assert.equal((outcome as any).regionKey, undefined, "the flat field must NOT exist")
    })

    it("a genuine classification becomes exactly one verdict, with identity from the witness", () => {
        const { messages, callback } = pairedScene()
        const map = classifyAsyncCallbacks(messages)
        const verdicts = callbackVerdictsFrom(map)

        assert.equal(verdicts.length, 1, "the real classification was discarded at the boundary")
        const v = verdicts[0]
        assert.equal(v.messageId, callback.info.id, "messageId is the callback message")
        assert.equal(v.partId, callback.parts[0].id, "partId is the callback part")
        assert.equal(v.childSessionId, CHILD)
        assert.equal(v.state, "completed")
        // §2.2: the pre-management offsets are stale after management and must not cross. The
        // census re-derives spans from the presented text.
        assert.equal((v as any).bodyStart, undefined, "stale bodyStart must not be carried")
        assert.equal((v as any).bodyEnd, undefined, "stale bodyEnd must not be carried")
    })

    it("the regionKey is the asyncRegionKey domain, NOT the grant domain", () => {
        const { messages, callback } = pairedScene()
        const verdicts = callbackVerdictsFrom(classifyAsyncCallbacks(messages))
        const key = verdicts[0].regionKey

        // The two identities are independently constructible, and only one of them is what the
        // census matches against. Naming both here is the point: they are confusable by eye, and
        // emitting the grant form would leave every lookup missing while looking plausible.
        const expected = asyncRegionKey({
            kind: "async-task-return-region",
            parentMessageId: callback.info.id,
            partId: callback.parts[0].id,
            region: "task_result",
        })
        const grantForm = regionGrantKey(callback.info.id, callback.parts[0].id, "task_result")
        assert.notEqual(expected, grantForm, "FIXTURE GUARD: the two domains must differ, or this proves nothing")
        assert.equal(key, expected, "wrong region-key domain at the boundary")
        assert.notEqual(key, grantForm, "emitted the promotion-grant identity instead")
    })

    it("CONTROL: an unpaired callback yields no verdict", () => {
        const { messages, callback } = unpairedScene()
        const map = classifyAsyncCallbacks(messages)
        const outcome: any = map.get(callback.info.id)
        // It must reach the map — a scene that never reached step 1 would make the zero below
        // true for the wrong reason.
        assert.ok(outcome, "FIXTURE GUARD: the candidate must be present-and-negative, not absent")
        assert.notEqual(outcome.kind, "classified", "FIXTURE GUARD: this scene must NOT classify")
        assert.equal(callbackVerdictsFrom(map).length, 0, "a declined outcome became a verdict")
    })
})

describe("CP-ctx-047 B1 — the production consequence: mass lands in regions, not prose", () => {
    /**
     * This is the row-4/8/9 claim, and it is the one worth having. The boundary mapping is a
     * detail; what the defect actually did was route real callback mass into `text` as a single
     * prose unit. The auditor measured exactly that: one 562-character `prose` unit, no
     * callback-region or callback-envelope units.
     */
    it("a real classified callback partitions into envelope + region units", () => {
        const { messages, callback } = pairedScene()
        const verdicts = callbackVerdictsFrom(classifyAsyncCallbacks(messages))
        const census = censusComposition({
            messages,
            activeBlocks: new Map(),
            callbacks: verdicts,
            managedRegionKeys: new Set<string>(),
            withheldRegionKeys: new Set<string>(),
        })

        const ofCallback = census.units.filter((u: any) => u.owner?.regionKey === verdicts[0].regionKey)
        assert.ok(ofCallback.length > 0, "no unit is owned by the region - the verdict never reached the census")
        assert.ok(
            ofCallback.some((u: any) => u.channel === "callback-region"),
            "no callback-region unit: the interior was not attributed to the region",
        )
        // The whole callback part must not survive as one undifferentiated prose unit, which is
        // the exact shape the defect produced.
        const proseOverWholeCallback = census.units.filter(
            (u: any) => u.channel === "user-text" && u.text === callback.parts[0].text,
        )
        assert.equal(proseOverWholeCallback.length, 0, "the callback is still being counted as prose")
    })

    it("NEGATIVE CONTROL: with no verdicts the same bytes ARE prose, and the classes are incomplete", () => {
        const { messages, callback } = pairedScene()
        // Omitting `callbacks` is §2.6's "not walked" — distinct from an empty array, and the
        // distinction is what the defect destroyed by supplying [] for a class it never walked.
        const unwalked = censusComposition({ messages, activeBlocks: new Map() })
        assert.ok(
            unwalked.incomplete.includes("callback-region"),
            "omitting the class must mark it incomplete, never a known zero",
        )

        const walkedEmpty = censusComposition({
            messages,
            activeBlocks: new Map(),
            callbacks: [],
            managedRegionKeys: new Set<string>(),
            withheldRegionKeys: new Set<string>(),
        })
        assert.ok(
            !walkedEmpty.incomplete.includes("callback-region"),
            "an empty array is a COMPLETE known zero - that is why supplying it wrongly was silent",
        )
        assert.ok(
            walkedEmpty.units.some((u: any) => u.channel === "user-text" && u.text === callback.parts[0].text),
            "FIXTURE GUARD: with no verdict these bytes really are prose - which is what the " +
                "positive test above proves the repair changes",
        )
    })

    it("a managed region is attributed managed once the verdict carries the right key", () => {
        const { messages } = pairedScene()
        const verdicts = callbackVerdictsFrom(classifyAsyncCallbacks(messages))
        // Production builds `managedRegionKeys` from `manage.regionRevisions`, whose keys are
        // minted by `asyncRegionKey`. Feeding the verdict's own key proves the domains MEET —
        // which is the property a wrong domain would break invisibly, since a missing lookup
        // reports "not managed" rather than failing.
        const census = censusComposition({
            messages,
            activeBlocks: new Map(),
            callbacks: verdicts,
            managedRegionKeys: new Set<string>([verdicts[0].regionKey]),
            withheldRegionKeys: new Set<string>(),
        })
        const region = census.units.filter(
            (u: any) => u.owner?.regionKey === verdicts[0].regionKey && u.channel === "callback-region",
        )
        assert.ok(region.length > 0, "FIXTURE GUARD: there must be a region unit to attribute")
        assert.ok(region.every((u: any) => u.managed === true), "the interior was not marked managed")
    })
})

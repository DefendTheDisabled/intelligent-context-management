/**
 * CP-040 4c — async-callback message-ref promotion and the region grant (§4.2, §4.4, §10.4).
 *
 * SUBJECT, stated exactly because proximity is not coverage: these drive `handlePromote` with a
 * MESSAGE ref and assert what lands in the ONE grant datum, and then drive the COMPRESS TOOL to
 * assert what consumes it (§4.6). They do NOT drive body tools — prune/extract-distill on a
 * region is Tier B, and no body read of a `region:` key exists yet. A test here that appeared to
 * show a body tool honouring the grant would be testing a fiction.
 *
 * Compress is the one Tier-A consumer, which is why it is in this file rather than a later
 * lane's: the grant would otherwise be inert, and an inert grant that reports green is the
 * silent-inertness signature §12.2 names.
 *
 * FIXTURE FAITHFULNESS. Envelopes come from `fixtures/opencode-task-return-envelopes.json`,
 * captured from OpenCode's own render path, and config is derived with
 * `deepCloneConfig(defaultConfig)` rather than hand-enumerated. Both choices are deliberate:
 * hand-written envelope bytes would assert against a template rather than the artifact, and a
 * hand-listed config is the failure class that has now cost this wave two lanes — it throws the
 * moment a change drives a previously-skipped path, and repairing one section just moves the
 * throw to the next.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import { createTestSessionState as createRawSessionState } from "./ordinary-epoch-fixture.js"
import { handlePromote } from "../lib/commands/promote.js"
import { createCompressTool } from "./kernel-tool-context.js"
import { exitManagementPhase } from "../lib/state/phase-lifecycle.js"
import { stepChronology, countSteps } from "../lib/state/utils.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"
import {
    getInstructionBeingExecuted,
    isUserAuthoredMessage,
    messageGrantKey,
    regionGrantKey,
} from "../lib/messages/utils.js"
import { asyncRegionKey, asyncRegionTargetFor } from "../lib/messages/async-task-return.js"
import {
    buildAsyncRegionContext,
    materializeRegionAt,
} from "../lib/messages/target-classification.js"
import { withLegacyProtection } from "./legacy-protection-fixture.js"

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURE = JSON.parse(
    readFileSync(join(HERE, "fixtures", "opencode-task-return-envelopes.json"), "utf8"),
)
const CHILD: string = FIXTURE.childSessionId
const PARENT = "ses_parent00000000000000000000000000"

const bytes = (name: string): string => {
    const found = FIXTURE.cases.find((c: any) => c.name === name)
    assert.ok(found, `fixture case "${name}" is missing — regenerate the capture`)
    return found.text
}

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
}

let seq = 0
const partId = () => `prt_fixture${String(++seq).padStart(20, "0")}`

const callbackMessage = (text: string, over: { extraParts?: any[] } = {}): any => ({
    info: {
        id: `msg_callback${String(++seq).padStart(18, "0")}`,
        role: "user",
        sessionID: PARENT,
        agent: "build",
        model: { providerID: "anthropic", modelID: "claude-opus-5" },
        time: { created: 1_756_000_100_000 },
    },
    parts: [{ id: partId(), type: "text", synthetic: true, text }, ...(over.extraParts ?? [])],
})

const taskStartMessage = (over: { status?: string } = {}): any => ({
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
                status: over.status ?? "completed",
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

const humanMessage = (text: string): any => ({
    info: {
        id: `msg_human${String(++seq).padStart(21, "0")}`,
        role: "user",
        sessionID: PARENT,
        agent: "build",
        model: { providerID: "anthropic", modelID: "claude-opus-5" },
        time: { created: 1_756_000_000_000 },
    },
    parts: [{ id: partId(), type: "text", text }],
})

const makeConfig = (): any => withLegacyProtection(deepCloneConfig(defaultConfig))

function stateFor(messages: any[]): any {
    const state: any = createRawSessionState()
    state.sessionId = PARENT
    state.agentName = "test-agent"
    state.contextAwareness.managementPhaseActive = true
    messages.forEach((m, i) => {
        const ref = `msg${String(i).padStart(4, "0")}`
        state.messageRefs.byRef.set(ref, m.info.id)
        state.messageRefs.byRawId.set(m.info.id, ref)
    })
    // CP-040 §4.4 — production sets this from the same chronology the delivery age reads
    // (`countSteps` is a projection of `stepChronology`). Leaving it at its 0 default made every
    // callback look delivered-this-step regardless of how many steps the fixture contained.
    state.currentStep = stepChronology(state, messages, new Set<string>()).total
    return state
}

const cmdCtx = (state: any, config: any, messages: any[], args: string[]): any => ({
    client: {},
    state,
    config,
    logger: noopLogger,
    sessionId: PARENT,
    messages,
    args,
})

/** Build the standard three-message conversation: instruction, task start, callback. */
const conversation = (
    callbackText: string,
    over: { status?: string; extraParts?: any[]; ageSteps?: number } = {},
) => {
    const messages = [
        humanMessage("THE ACTUAL INSTRUCTION"),
        taskStartMessage({ status: over.status }),
        callbackMessage(callbackText, { extraParts: over.extraParts }),
        ...agingSteps(over.ageSteps ?? AGED),
    ]
    return { messages, state: stateFor(messages), callbackRef: "msg0002" }
}

/**
 * §7 T-8.1's ARM-SEPARATION MECHANISM — and after audit finding 060-B1 withdrew the branch-object
 * assertion, the CP's ONLY one.
 *
 * The converged compress-only grant arms render byte-identically BY DESIGN: a withheld body and a
 * natively-compacted one are different causes with the same consequence, so one line is right.
 * That convergence is correct and must not be "fixed". But it means an exact assertion over
 * IDENTICAL fixtures cannot tell which arm produced a line — a mis-wired or silently dead arm
 * passes green, and "identity binding" (hardcoding the rendered `msgRef`, or taking the size from
 * a constant) is unobservable. The CP predicts exactly this: *"A suite asserting exact strings
 * over identical fixtures stays green on the middle one. That green is the finding."*
 *
 * T-8.1's answer is one fixture per arm, distinct in BOTH `msgRef` and size, so no assertion can
 * be satisfied by a sibling's output. Both axes here come from real artifacts rather than
 * hand-written bytes, which this file's fixture-faithfulness rule requires: the SIZE from a
 * different captured envelope in the corpus, and the REF by re-indexing the callback's own
 * mapping — the same `messageRefs` pair `stateFor` writes.
 */
const armFixture = (envelope: string, msgRef: string) => {
    const c = conversation(bytes(envelope))
    const callbackId = c.messages[2].info.id
    c.state.messageRefs.byRef.delete("msg0002")
    c.state.messageRefs.byRef.set(msgRef, callbackId)
    c.state.messageRefs.byRawId.set(callbackId, msgRef)
    return { ...c, callbackRef: msgRef }
}

// ===========================================================================
// 0. The instrument checks itself before it is trusted
// ===========================================================================

describe("CP-040 4c — fixture and config faithfulness", () => {
    it("the derived config actually protects `task`, so the grant has something to grant past", () => {
        // If this ever goes false, every "the grant was inserted" assertion below would be
        // passing through the `already eligible` branch instead, and would report green while
        // testing nothing.
        const config = makeConfig()
        const protectedSomewhere =
            config.tools.settings.protectedTools.includes("task") ||
            config.tools.compress.protectedTools.includes("task")
        assert.equal(protectedSomewhere, true)
    })

    it("a classified callback is NOT user-authored — the premise the branch split rests on", () => {
        const { messages } = conversation(bytes("completed.plain"))
        const callback = messages[2]
        assert.equal(isUserAuthoredMessage(callback), false)

        // POSITIVE CONTROL: the same predicate, the same instrument, on the message that IS
        // authored. Without this, a predicate returning false to everything would satisfy the
        // assertion above.
        assert.equal(isUserAuthoredMessage(messages[0]), true)
    })
})

// ===========================================================================
// 1. The grant — one call, one canonical key, keyed on durable identity
// ===========================================================================

/**
 * SF-1 (Tier A audit), applied to the region class — promotion must state what the ACTIVE FORM
 * supports, never hand back an address every consumer denies.
 *
 * THE DEFECT THESE PIN. The region success line named `msgNNNN-<tag>` unconditionally, without
 * consulting the materializer. After a native compaction every pre-compaction callback resolves
 * `bodyless{native-compacted}` — still present in raw history, so still classifiable and still
 * promotable — and `classifyAsyncRegionOperation` rejects BOTH body operations on every bodyless
 * form. So promotion SUCCEEDED while advertising an address guaranteed to fail: SF-1's exact
 * shape, one class over.
 *
 * WHAT IS NOT CHANGED, asserted here so a later reader does not "fix" it: the bodyless gate is
 * correct, and the grant is still MINTED. The grant is what releases the callback's logical Task
 * hold at compress's own decision surface, so on a bodyless-but-live message it buys a real reach
 * — which the third test drives rather than asserts.
 *
 * EVERY NEGATIVE RENDERS BOTH WAYS, per this file's standing doctrine: `doesNotMatch(/manage it
 * as/)` cannot distinguish "the address was correctly withheld" from "the line changed shape", so
 * the live arm renders the same scene with the address present.
 */
describe("CP-040 §4.2 SF-1 — promotion never advertises an address the matrix rejects", () => {
    it("natively compacted: withholds the address and states the compress reach; live keeps it", async () => {
        // CONTROL ARM — the same scene with nothing compacted. Without this the negative below
        // would pass equally if the address had simply been deleted from the line outright.
        const live = conversation(bytes("completed.plain"))
        const liveResult = await handlePromote(
            cmdCtx(live.state, makeConfig(), live.messages, [live.callbackRef]),
        )
        assert.equal(liveResult.success, true, liveResult.message)
        assert.match(
            liveResult.message,
            // CP-ctx-060 BLOCK 15 deletes the `manage it as` METHOD wrapper, not the address:
            // the ref is the fact ICM minted and no agent can derive, and it survives in the row
            // head where it names the occurrence. The teaching this line exists for is intact.
            /^Promoted for management:\nmsg0002  task return, `msg0002-task_result`  ~\d+$/,
            "a live region still teaches the addressable shape",
        )

        // COMPACTED ARM. T-8.1: its own envelope and its own `msgRef`, distinct from the
        // overflow-withheld arm below, so neither arm's assertion can be satisfied by the other.
        const c = armFixture("completed.plain", "msg0043")
        const callback = c.messages[2]
        // The finding's own scene: native compaction. `isNativelyCompacted` reads this against
        // each message's creation time, so one field reproduces it for the whole pre-compaction
        // span exactly as production does.
        c.state.lastCompaction = 1_756_000_200_000

        // ASSERT THE FIXTURE'S OWN PREMISE. Without it this test would still pass if the region
        // resolved `raw` and the address vanished for an unrelated reason — it would then be
        // asserting the absence of a string rather than the handling of a bodyless form.
        const { active } = materializeRegionAt(
            buildAsyncRegionContext(c.state, c.messages),
            callback.info.id,
            "task_result",
            `${c.callbackRef}-task_result`,
        )
        assert.equal(active.kind, "bodyless", "premise: the region must be bodyless in this scene")
        assert.equal((active as any).reason, "native-compacted", "premise: and for THIS reason")

        const result = await handlePromote(
            cmdCtx(c.state, makeConfig(), c.messages, [c.callbackRef]),
        )
        assert.equal(result.success, true, result.message)
        assert.doesNotMatch(
            result.message,
            /manage it as/,
            "both body operations reject this form — the address must not be offered",
        )
        // CP-ctx-060 BLOCKS 10, 10a — the cause AND the standing anchor sentence are both
        // deleted with no successor. `compress only` survives because the standing prompt
        // promises a body reach this form does not have, so a bare grant would leave the agent
        // expecting an operation the matrix refuses; the cause inside it does not survive,
        // because the agent's next call is the same whichever condition produced the refusal.
        //
        // §7 T-8.1 — this arm is byte-identical to the overflow-withheld arm below. That
        // convergence is INTENDED (one consequence, one line) and the two tests' distinct
        // scenes are the arm-separation mechanism that keeps each separately exercised.
        // EXACT whole line, no `\d+`. A wildcard size here is what made identity binding
        // unobservable on the converged arms: a hardcoded `msgRef` or a constant size still
        // satisfied it, so the mutation that should have died passed green.
        assert.equal(
            result.message,
            "Promoted for management:\nmsg0043  task return  ~4; compress only",
            "the reach the grant bought, with no cause and no anchor sentence",
        )

        // STILL MINTED. The grant is not withheld with the address: it is what compress reads.
        assert.equal(
            c.state.promotedCallIds.has(
                regionGrantKey(callback.info.id, callback.parts[0].id, "task_result"),
            ),
            true,
            "a bodyless region is still worth granting — compress consumes the key",
        )
    })

    it("overflow-withheld: names the withholding rather than an address", async () => {
        // T-8.1: a DIFFERENT captured envelope (so a different region body size) and a different
        // `msgRef` from the natively-compacted arm above. Both axes differ, per the CP's table.
        const c = armFixture("completed.evidence_line", "msg0047")
        const callback = c.messages[2]
        const target = asyncRegionTargetFor({
            parentMessageId: callback.info.id,
            partId: callback.parts[0].id,
            region: "task_result",
        })
        assert.ok(target, "the fixture callback must mint a region target")
        c.state.overflowWithheldRegionKeys.add(asyncRegionKey(target!))

        const result = await handlePromote(
            cmdCtx(c.state, makeConfig(), c.messages, [c.callbackRef]),
        )
        assert.equal(result.success, true, result.message)
        assert.doesNotMatch(result.message, /manage it as/)
        // Byte-identical to the native-compacted arm above, deliberately: a withheld body and a
        // natively-compacted one are different CAUSES with the same CONSEQUENCE for the agent —
        // no body operation is available, compress is the reach — so one line is right. The two
        // arms are separated by their distinct fixtures, not by their text (§7 T-8.1).
        // EXACT whole line, and deliberately NOT byte-identical to the natively-compacted arm's
        // expectation: same rendered SHAPE, different ref and different size. The shape is what
        // the convergence guarantees; the ref and size are what keep the two arms separable.
        assert.equal(
            result.message,
            "Promoted for management:\nmsg0047  task return  ~113; compress only",
        )
    })

    it("the grant retained on a bodyless region is not empty — compress folds it, unpromoted holds", async () => {
        // This is the justification for minting at all, DRIVEN rather than asserted. If the grant
        // bought nothing on a bodyless form, the honest disposition would be a reject.
        const withheldKey = (s: any, msgs: any[], callbackId: string): void => {
            const cb = msgs.find((m) => m.info.id === callbackId)
            const t = asyncRegionTargetFor({
                parentMessageId: cb.info.id,
                partId: cb.parts[0].id,
                region: "task_result",
            })
            assert.ok(t, "region target")
            s.overflowWithheldRegionKeys.add(asyncRegionKey(t!))
        }

        // UNPROMOTED ARM — the Task hold stands, so the callback anchors.
        const a = compressConversation()
        withheldKey(a.state, a.messages, a.callbackId)
        const r1 = await runCompress(a.state, a.messages, makeConfig(), "msg0000", "msg0003")
        assert.equal(r1.ok, true, `compress threw: ${r1.error}`)
        assert.equal(
            stagedCompress(a.state).manageableMessageIds.includes(a.callbackId),
            false,
            "without the grant the callback is held",
        )

        // PROMOTED ARM — same bodyless scene, grant minted, callback now folds.
        const b = compressConversation()
        withheldKey(b.state, b.messages, b.callbackId)
        const p = await handlePromote(cmdCtx(b.state, makeConfig(), b.messages, [b.callbackRef]))
        assert.equal(p.success, true, p.message)
        assert.doesNotMatch(p.message, /manage it as/, "premise: this region really is bodyless")
        const r2 = await runCompress(b.state, b.messages, makeConfig(), "msg0000", "msg0003")
        assert.equal(r2.ok, true, `compress threw: ${r2.error}`)
        assert.equal(
            stagedCompress(b.state).manageableMessageIds.includes(b.callbackId),
            true,
            "the retained grant releases the Task hold — so it was worth minting",
        )
    })
})

describe("CP-040 §4.2/§4.4 — promoting a callback message grants its one region", () => {
    it("inserts exactly one key, and it is the region key over raw MessageID/PartID", async () => {
        const { messages, state, callbackRef } = conversation(bytes("completed.plain"))
        const callback = messages[2]

        const before = state.promotedCallIds.size
        const result = await handlePromote(cmdCtx(state, makeConfig(), messages, [callbackRef]))

        assert.equal(result.success, true, result.message)
        assert.equal(state.promotedCallIds.size - before, 1, "exactly one grant key")

        const expected = regionGrantKey(callback.info.id, callback.parts[0].id, "task_result")
        assert.equal(state.promotedCallIds.has(expected), true)

        // NEVER the rendered label (§3.3): a fork rebuilds every msgNNNN, so a grant keyed on
        // one would silently point elsewhere afterwards.
        assert.equal(state.promotedCallIds.has(callbackRef), false)
        assert.equal(state.promotedCallIds.has(`${callbackRef}-task_result`), false)
        // And never the message-scale key — that is a different class with a different effect.
        assert.equal(state.promotedCallIds.has(messageGrantKey(callback.info.id)), false)
    })

    it("reports the region AND the address that now resolves", async () => {
        // THIS TEST HAS TRACKED ONE CONDITION THROUGH THREE STATES, and the condition — not the
        // string — is what it exists to assert: the result must name an address that WORKS.
        //
        //   1. Lane 4c named `msg0002-task_result`. That was a DEFECT: a region has no callID,
        //      so the ref was absent from `manageableIdMap` and every body tool denied it.
        //      Promotion succeeded while handing back an address that failed everywhere.
        //   2. Wave-end fix 3 withdrew the address and pointed at compress instead — correct
        //      then, and explicit that "what is withdrawn is only the part that was never
        //      usable: the address."
        //   3. Lane B2 routes region refs through prune and extract-distill, so that address now
        //      resolves. The withdrawal's own stated reason has ended, and the address returns.
        //
        // So the assertion inverts deliberately rather than being relaxed: what was once a
        // handle no tool could resolve is now the exact form the agent must type to manage it.
        const { messages, state, callbackRef } = conversation(bytes("completed.plain"))
        const result = await handlePromote(cmdCtx(state, makeConfig(), messages, [callbackRef]))

        // THE SCALE ASYMMETRY, shown with both real refs (§6.1 S40-2): `msg0002` grants,
        // `msg0002-task_result` manages. Nothing else in the corpus states that promotion and
        // management take different address scales for one object, and an agent assuming
        // symmetry types the wrong form at one of the two steps. That teaching SURVIVES
        // CP-ctx-060 intact — BLOCKS 15/15a move the minted ref into the row head and delete
        // only the `manage it as` method wrapper around it and the standing anchor sentence
        // after it. The ref is the fact ICM minted; the imperative was method the prompt owns.
        assert.equal(
            result.message,
            "Promoted for management:\nmsg0002  task return, `msg0002-task_result`  ~4",
        )
        // The grant itself stays message-scale and durably keyed — asserted here too, because
        // handing back a compound ref must not tempt a future change into keying the GRANT on
        // one. That is the half of fix 3's concern which does NOT expire.
        assert.equal(state.promotedCallIds.has(`${callbackRef}-task_result`), false)
    })

    it("a second promote reports the form-aware existing grant and adds nothing", async () => {
        const { messages, state, callbackRef } = conversation(bytes("completed.plain"))
        const config = makeConfig()
        await handlePromote(cmdCtx(state, config, messages, [callbackRef]))
        const size = state.promotedCallIds.size

        const again = await handlePromote(cmdCtx(state, config, messages, [callbackRef]))
        assert.equal(again.success, false)
        // BLOCK 39 — converges on BLOCK 6's sync duplicate grammar. `in this phase` is
        // structural, and nothing is MINTED on a duplicate, so the address goes with it
        // (BLOCK 14's ruling): the region-ref construction rule is in the standing prompt.
        assert.equal(again.message, "Not promoted:\nmsg0002: already promoted")
        assert.equal(state.promotedCallIds.size, size)
    })

    it("the grant is phase-scoped — exiting the phase clears it", async () => {
        const { messages, state, callbackRef } = conversation(bytes("completed.plain"))
        await handlePromote(cmdCtx(state, makeConfig(), messages, [callbackRef]))
        assert.equal(state.promotedCallIds.size, 1, "precondition")

        exitManagementPhase(state)
        assert.equal(state.promotedCallIds.size, 0)
    })
})

describe("CP-ctx-054 L2 — async raw promotion reports the four S×C states", () => {
    for (const { s, c, success, line } of [
        {
            s: false,
            c: false,
            success: false,
            // BLOCK 14 — nothing is minted on a decline, so the address does NOT survive here.
            line: "Not promoted:\nmsg0002: already eligible",
        },
        // §7 T-7 — the three GRANT rows below are now byte-IDENTICAL, and that three-way
        // equality is the collapse's defining property: BLOCK 15 removes the
        // `!bodyProtected && compressProtected` ternary entirely, and BLOCK 10 removes the
        // anchor sentence, so once `was already eligible` (a narration of non-change) goes
        // there is nothing left for either flag to vary. An accidentally-preserved ternary
        // cannot satisfy this.
        {
            s: false,
            c: true,
            success: true,
            line: "Promoted for management:\nmsg0002  task return, `msg0002-task_result`  ~4",
        },
        {
            s: true,
            c: false,
            success: true,
            line: "Promoted for management:\nmsg0002  task return, `msg0002-task_result`  ~4",
        },
        {
            s: true,
            c: true,
            success: true,
            line: "Promoted for management:\nmsg0002  task return, `msg0002-task_result`  ~4",
        },
    ]) {
        it(`S=${Number(s)}/C=${Number(c)}`, async () => {
            const { messages, state, callbackRef } = conversation(bytes("completed.plain"))
            const config = makeConfig()
            config.tools.settings.protectedTools = s ? ["task"] : []
            config.tools.compress.protectedTools = c ? ["task"] : []

            const result = await handlePromote(cmdCtx(state, config, messages, [callbackRef]))
            assert.equal(result.success, success)
            assert.equal(result.message, line)
            assert.equal(state.promotedCallIds.size, success ? 1 : 0)
            assert.equal(result.message.startsWith("Promoted for management:"), success)
        })
    }

    it("C=0 declines a bodyless form without minting or leaking an address", async () => {
        const { messages, state, callbackRef } = conversation(bytes("completed.plain"))
        const callback = messages[2]
        state.lastCompaction = 1_756_000_200_000
        const config = makeConfig()
        config.tools.settings.protectedTools = ["task"]
        config.tools.compress.protectedTools = []

        const result = await handlePromote(cmdCtx(state, config, messages, [callbackRef]))
        assert.equal(result.success, false)
        assert.equal(
            result.message,
            // BLOCK 11 — the BARE ref. Five spans go: the C=false null result, the structural
            // `nothing to promote — ` stem (the `Not promoted:` header states it), `${region}`
            // (a classified callback exposes exactly one region and the agent typed `msgNNNN`),
            // the cause, and the terminal period. The colon goes WITH the clause rather than
            // dangling — `msg0002:` would read as a sentence whose predicate failed to render.
            "Not promoted:\nmsg0002",
        )
        assert.doesNotMatch(result.message, /msg0002-task_result/)
        assert.equal(
            state.promotedCallIds.has(
                regionGrantKey(callback.info.id, callback.parts[0].id, "task_result"),
            ),
            false,
        )
    })
})

// ===========================================================================
// 2. State selects the region, and the mapping is NOT a bijection (§10.4)
// ===========================================================================

describe("CP-040 §3.3 — resolved state selects the region tag", () => {
    // `completed` -> task_result; `error` AND `cancelled` -> task_error (task-return.ts:235).
    // A two-state fixture would pass while leaving a whole terminal state untested, which §10.4
    // calls out by name.
    const cases: Array<[string, string, string]> = [
        ["completed.plain", "completed", "task_result"],
        ["error.E1_classified", "error", "task_error"],
        ["cancelled.plain", "cancelled", "task_error"],
    ]

    for (const [fixtureName, state_, expectedTag] of cases) {
        it(`${state_} exposes ${expectedTag}`, async () => {
            const { messages, state, callbackRef } = conversation(bytes(fixtureName))
            const callback = messages[2]

            const result = await handlePromote(cmdCtx(state, makeConfig(), messages, [callbackRef]))
            assert.equal(result.success, true, result.message)

            const expected = regionGrantKey(callback.info.id, callback.parts[0].id, expectedTag)
            assert.equal(state.promotedCallIds.has(expected), true, `expected ${expectedTag}`)
            assert.equal(state.promotedCallIds.size, 1, "one region, one key")

            // THE RENDERED LINE TOO, not just the key — added after mutation testing showed
            // this loop could not see a hardcoded tag in the result line. The key is built from
            // `classification.regionTag` directly, so pinning only the key leaves what the agent
            // is actually TOLD unasserted, and being told the wrong region is being told the
            // callback succeeded when it was cancelled.
            //
            // Naming the RIGHT region is the property this loop has always been about, and it is
            // unchanged by CP-ctx-060 — only where the tag sits has moved. BLOCK 15a replaces the
            // `its <tag> region` phrase with the minted region REF in the row head, so the tag is
            // still named, now in the exact form a body tool resolves. (The older note here said
            // the line is keyed on `msgNNNN` because the compound form "was an address no body
            // tool resolves"; Lane B2 ended that, and the address returned on grant arms.)
            assert.match(
                result.message,
                new RegExp(`${callbackRef}  task return, \`${callbackRef}-${expectedTag}\``),
                `result line must name ${expectedTag}`,
            )
            assert.doesNotMatch(
                result.message,
                new RegExp(expectedTag === "task_result" ? "task_error" : "task_result"),
                "result line must not name the other region",
            )
        })
    }

    it("error and cancelled produce the same TAG but never the same KEY", () => {
        // The non-bijection is real at the tag level and must not become one at the key level:
        // the key carries the durable IDs, which differ per callback.
        const a = conversation(bytes("error.E1_classified"))
        const b = conversation(bytes("cancelled.plain"))
        const ka = regionGrantKey(a.messages[2].info.id, a.messages[2].parts[0].id, "task_error")
        const kb = regionGrantKey(b.messages[2].info.id, b.messages[2].parts[0].id, "task_error")
        assert.notEqual(ka, kb)
    })
})

// ===========================================================================
// 3. The C-2 interaction — the finding this lane owes an answer for
// ===========================================================================

describe("CP-040 §4.1 — a callback is never 'the instruction being executed', in either direction", () => {
    it("a delivered callback does not displace the real instruction", async () => {
        // The fail-open direction. The callback is the LAST user-role message; if the guards
        // still selected positionally, the human instruction would stop being current and
        // become promotable — which is exactly the defect 4a-close repaired.
        const { messages } = conversation(bytes("completed.plain"))
        const instruction = getInstructionBeingExecuted(messages)
        assert.equal(instruction?.info.id, messages[0].info.id, "the AUTHORED message is current")
        assert.notEqual(instruction?.info.id, messages[2].info.id)
    })

    it("the real instruction stays refused while a callback sits after it", async () => {
        const { messages, state } = conversation(bytes("completed.plain"))
        const result = await handlePromote(cmdCtx(state, makeConfig(), messages, ["msg0000"]))
        assert.equal(result.success, false)
        assert.match(result.message, /instruction you are currently executing/)
        assert.equal(state.promotedCallIds.size, 0, "no grant leaked")
    })

    it("the callback itself is NOT refused as the current instruction", async () => {
        // The over-protection direction. C-2 lives inside the user-authored branch, which a
        // pure callback never enters; and even if it did, `getInstructionBeingExecuted` selects
        // on authorship so it could not name one. Promotion therefore succeeds.
        const { messages, state, callbackRef } = conversation(bytes("completed.plain"))
        const result = await handlePromote(cmdCtx(state, makeConfig(), messages, [callbackRef]))
        assert.equal(result.success, true, result.message)
        assert.doesNotMatch(result.message, /instruction you are currently executing/)
    })
})

// ===========================================================================
// 4. The decorated callback — region only, never also the message
// ===========================================================================

describe("CP-040 §4.4 step 3 before step 4 — a decorated callback grants the region only", () => {
    const authoredCoPart = () => ({ id: partId(), type: "text", text: "TYPED BY THE USER" })

    it("is both classified AND user-authored — the fixture's premise", () => {
        const { messages } = conversation(bytes("completed.plain"), {
            extraParts: [authoredCoPart()],
        })
        assert.equal(
            isUserAuthoredMessage(messages[2]),
            true,
            "the non-synthetic co-part authors it",
        )
    })

    it("grants the region key and NOT the message key", async () => {
        const { messages, state, callbackRef } = conversation(bytes("completed.plain"), {
            extraParts: [authoredCoPart()],
        })
        const callback = messages[2]

        const result = await handlePromote(cmdCtx(state, makeConfig(), messages, [callbackRef]))
        assert.equal(result.success, true, result.message)

        assert.equal(
            state.promotedCallIds.has(
                regionGrantKey(callback.info.id, callback.parts[0].id, "task_result"),
            ),
            true,
            "the region is reachable",
        )
        // The load-bearing negative: a `msg:` key here would release the step-4 anchor and make
        // the user's own typed text foldable, contradicting §4.6's required outcome that a
        // non-synthetic co-part anchors the parent regardless of promotion.
        assert.equal(
            state.promotedCallIds.has(messageGrantKey(callback.info.id)),
            false,
            "the message-scale grant must NOT be minted",
        )
        assert.equal(state.promotedCallIds.size, 1)
    })
})

// ===========================================================================
// 5. Non-classified outcomes teach three different corrections
// ===========================================================================

describe("CP-040 §4.3 — decline and retryable are distinct from each other and from failure", () => {
    it("a prior-output callback is DECLINED, with its own text and no grant", async () => {
        const { messages, state, callbackRef } = conversation(bytes("error.E1_prior"))
        const result = await handlePromote(cmdCtx(state, makeConfig(), messages, [callbackRef]))

        assert.equal(result.success, false)
        assert.match(result.message, /carries prior output/)
        assert.match(result.message, /still compressible as a whole message/)
        assert.equal(state.promotedCallIds.size, 0)
    })

    it("a non-finalized source task is RETRYABLE, with different text", async () => {
        const { messages, state, callbackRef } = conversation(bytes("completed.plain"), {
            status: "running",
        })
        const result = await handlePromote(cmdCtx(state, makeConfig(), messages, [callbackRef]))

        assert.equal(result.success, false)
        assert.match(result.message, /has not finalized yet/)
        assert.equal(state.promotedCallIds.size, 0)
    })

    it("the three rejection texts are pairwise distinct", async () => {
        // They teach different corrections, so a shared string is a defect (§4.2). Asserting
        // this directly is cheaper than discovering later that two collapsed.
        const config = makeConfig()
        const declined = conversation(bytes("cancelled.prior"))
        const retryable = conversation(bytes("completed.plain"), { status: "running" })
        const alreadyDone = conversation(bytes("completed.plain"))

        const a = await handlePromote(
            cmdCtx(declined.state, config, declined.messages, [declined.callbackRef]),
        )
        const b = await handlePromote(
            cmdCtx(retryable.state, config, retryable.messages, [retryable.callbackRef]),
        )
        await handlePromote(
            cmdCtx(alreadyDone.state, config, alreadyDone.messages, [alreadyDone.callbackRef]),
        )
        const c = await handlePromote(
            cmdCtx(alreadyDone.state, config, alreadyDone.messages, [alreadyDone.callbackRef]),
        )

        const texts = [a.message, b.message, c.message]
        assert.equal(new Set(texts).size, 3, `expected three distinct texts, got ${texts}`)
    })
})

// ===========================================================================
// 6. Regression — the paths this branch inserted itself in front of
// ===========================================================================

describe("CP-040 4c — the pre-existing message-ref meanings are unchanged", () => {
    it("an ordinary human message still promotes as a whole message with a msg: key", async () => {
        // Not the current instruction: a later human message is.
        const messages = [
            humanMessage("AN EARLIER INSTRUCTION"),
            taskStartMessage(),
            callbackMessage(bytes("completed.plain")),
            humanMessage("THE CURRENT INSTRUCTION"),
        ]
        const state = stateFor(messages)

        const result = await handlePromote(cmdCtx(state, makeConfig(), messages, ["msg0000"]))
        assert.equal(result.success, true, result.message)
        assert.equal(state.promotedCallIds.has(messageGrantKey(messages[0].info.id)), true)
    })

    it("a message with no promotable content still reports the unchanged tool-part failure", async () => {
        const messages = [humanMessage("INSTRUCTION"), { ...taskStartMessage(), parts: [] }]
        const state = stateFor(messages)
        const result = await handlePromote(cmdCtx(state, makeConfig(), messages, ["msg0001"]))
        assert.equal(result.success, false)
        assert.match(result.message, /nothing in this message has protection that promotion lifts/)
    })
})

// ===========================================================================
// 5. COMPRESS — the one Tier-A consumer of the region grant (§4.6)
//
// Everything above asserts what promotion PUTS IN the grant. This section
// asserts what READS it. Without these, §4.6's ordering change is inert
// machinery that reports green — the signature §12.2 names, and the exact
// state this file was in before this section existed (suite count unchanged
// after the compress.ts edit, which is how the gap was caught).
// ===========================================================================

const asstText = (text: string): any => ({
    info: {
        id: `msg_asst${String(++seq).padStart(20, "0")}`,
        role: "assistant",
        sessionID: PARENT,
        time: { created: 1_756_000_020_000 },
    },
    parts: [
        { id: partId(), type: "step-start" },
        { id: partId(), type: "text", text },
    ],
})

/**
 * CP-040 §4.4 — age a callback past step protection.
 *
 * Each assistant message opens a step, exactly as a real one does. Without these, every fixture
 * modelled a callback delivered THIS step (age 0), which the delivery-age gate correctly
 * refuses. The conversations were unfaithful in a way that only became visible once recency
 * existed — production assistant messages carry `step-start`, these did not. Fixed here rather
 * than by relaxing the gate; the exact thresholds are pinned by their own tests below.
 */
const agingSteps = (n: number): any[] =>
    Array.from({ length: n }, (_, i) => asstText(`AGING STEP ${i}`))

/** Comfortably past the default stepProtection (4). Boundaries get dedicated tests. */
const AGED = 5

/** An all-synthetic host user message that is NOT a task callback (§3.1.3 default). */
const hostSynthetic = (text: string): any => ({
    info: {
        id: `msg_hostsyn${String(++seq).padStart(18, "0")}`,
        role: "user",
        sessionID: PARENT,
        agent: "build",
        model: { providerID: "anthropic", modelID: "claude-opus-5" },
        time: { created: 1_756_000_030_000 },
    },
    parts: [{ id: partId(), type: "text", synthetic: true, text }],
})

const makeClient = (messages: any[]): any => ({
    session: { messages: async () => ({ data: messages }), prompt: async () => {} },
    tui: { showToast: async () => {} },
})

const toolCtx = (state: any, messages: any[], config: any): any => ({
    client: makeClient(messages),
    config,
    workingDirectory: "",
    logger: noopLogger,
    getState: () => state,
})

async function runCompress(
    state: any,
    messages: any[],
    config: any,
    startId: string,
    endId: string,
    preserve?: string[],
): Promise<{ ok: boolean; error?: string }> {
    const tool = createCompressTool(toolCtx(state, messages, config)) as any
    try {
        await tool.execute(
            {
                topic: "Range Summary",
                content: { startId, endId, summary: "a short consolidated summary of the range" },
                ...(preserve ? { preserve } : {}),
            },
            // sessionID MUST equal state.sessionId: on a mismatch ensureSessionInitialized
            // calls resetSessionState, clearing promotedCallIds — silently erasing the very
            // grant these tests exist to observe.
            { sessionID: PARENT as any, ask: async () => {} } as any,
        )
        return { ok: true }
    } catch (error: any) {
        return { ok: false, error: error?.message ?? String(error) }
    }
}

const stagedCompress = (state: any): any =>
    state.stagedOps.find((op: any) => op.tool === "compress")

/**
 * THE SHAPE IS LOAD-BEARING, three ways:
 *
 *  - a LATER human message, so `getInstructionBeingExecuted` resolves OUTSIDE the compressed
 *    range. Without it C-4 refuses every case and the suite cannot tell "the callback anchored"
 *    from "the current-turn floor fired".
 *  - a plain assistant FILLER inside the range, because compress throws "Nothing to compress in
 *    range" when every member is protected. Without it the unpromoted-anchor case would throw
 *    and assert nothing about the callback.
 *  - an EARLIER human message, which anchors under C-3 and therefore proves the range is being
 *    filtered rather than wholly admitted.
 */
const compressConversation = (
    over: { extraParts?: any[]; trailing?: any[]; status?: string } = {},
) => {
    const filler = asstText("FILLER REPLY ".repeat(40))
    const callback = callbackMessage(bytes("completed.plain"), { extraParts: over.extraParts })
    const messages = [
        humanMessage("EARLIER INSTRUCTION"),
        filler,
        taskStartMessage({ status: over.status }),
        callback,
        ...(over.trailing ?? []),
        // Aged AFTER the range end, so the callback is manageable without enlarging the range.
        ...agingSteps(AGED),
        humanMessage("THE INSTRUCTION BEING EXECUTED"),
    ]
    return {
        messages,
        state: stateFor(messages),
        callbackRef: "msg0003",
        callbackId: callback.info.id as string,
        fillerId: filler.info.id as string,
        endRef: `msg${String(3 + (over.trailing?.length ?? 0)).padStart(4, "0")}`,
    }
}

describe("CP-040 §4.6 — compress consumes the region grant", () => {
    it("FIXTURE GUARD: the filler folds, so a later 'callback absent' means anchored, not empty", async () => {
        const { messages, state, callbackId, fillerId } = compressConversation()
        const r = await runCompress(state, messages, makeConfig(), "msg0000", "msg0003")
        assert.equal(r.ok, true, `compress threw: ${r.error}`)
        const op = stagedCompress(state)
        assert.ok(op, "compress staged")
        assert.equal(op.manageableMessageIds.includes(fillerId), true, "filler must fold")
        // And the callback is genuinely REACHABLE by this range — otherwise every assertion
        // below is vacuous, because a message that was never a range candidate is "absent from
        // manageableMessageIds" for the wrong reason. Proven positively: promoting it makes it
        // fold, which only a range member can do.
        const proof = compressConversation()
        const cfg = makeConfig()
        await handlePromote(cmdCtx(proof.state, cfg, proof.messages, [proof.callbackRef]))
        await runCompress(proof.state, proof.messages, cfg, "msg0000", "msg0003")
        assert.equal(
            stagedCompress(proof.state).manageableMessageIds.includes(proof.callbackId),
            true,
            "callback must be a range member, else the anchor assertions are vacuous",
        )
        assert.notEqual(callbackId, proof.callbackId, "control: distinct fixtures")
    })

    it("row 1 — classified + UNPROMOTED anchors as a Task occurrence", async () => {
        const { messages, state, callbackId, fillerId } = compressConversation()
        const r = await runCompress(state, messages, makeConfig(), "msg0000", "msg0003")
        assert.equal(r.ok, true, `compress threw: ${r.error}`)
        const op = stagedCompress(state)
        assert.equal(op.manageableMessageIds.includes(callbackId), false, "must anchor")
        assert.equal(op.manageableMessageIds.includes(fillerId), true, "control: filler folded")
    })

    it("row 2 — classified + PROMOTED folds", async () => {
        const { messages, state, callbackRef, callbackId } = compressConversation()
        const config = makeConfig()
        await handlePromote(cmdCtx(state, config, messages, [callbackRef]))
        const r = await runCompress(state, messages, config, "msg0000", "msg0003")
        assert.equal(r.ok, true, `compress threw: ${r.error}`)
        assert.equal(stagedCompress(state).manageableMessageIds.includes(callbackId), true)
    })

    it("row 4 — promoted + preserve:[msgNNNN] keeps the whole message", async () => {
        const { messages, state, callbackRef, callbackId } = compressConversation()
        const config = makeConfig()
        await handlePromote(cmdCtx(state, config, messages, [callbackRef]))
        const r = await runCompress(state, messages, config, "msg0000", "msg0003", [callbackRef])
        assert.equal(r.ok, true, `compress threw: ${r.error}`)
        assert.equal(
            stagedCompress(state).manageableMessageIds.includes(callbackId),
            false,
            "preserve must re-anchor what the grant released",
        )
    })

    it("row 3a — promoted + a SYNTHETIC reminder co-part still folds", async () => {
        // Distinct from row 1 on purpose: both end in "the message is present/absent", but the
        // mechanism differs. Here Task protection is RELEASED by the grant and step 4 does not
        // re-anchor, because a synthetic co-part leaves the message all-synthetic.
        const { messages, state, callbackRef, callbackId } = compressConversation({
            extraParts: [{ id: partId(), type: "text", synthetic: true, text: "<reminder/>" }],
        })
        const config = makeConfig()
        await handlePromote(cmdCtx(state, config, messages, [callbackRef]))
        const r = await runCompress(state, messages, config, "msg0000", "msg0003")
        assert.equal(r.ok, true, `compress threw: ${r.error}`)
        assert.equal(stagedCompress(state).manageableMessageIds.includes(callbackId), true)
    })

    it("row 3b — promoted + a NON-SYNTHETIC co-part anchors at step 4", async () => {
        const { messages, state, callbackRef, callbackId } = compressConversation({
            extraParts: [{ id: partId(), type: "text", text: "typed by the user" }],
        })
        const config = makeConfig()
        await handlePromote(cmdCtx(state, config, messages, [callbackRef]))
        const r = await runCompress(state, messages, config, "msg0000", "msg0003")
        assert.equal(r.ok, true, `compress threw: ${r.error}`)
        assert.equal(
            stagedCompress(state).manageableMessageIds.includes(callbackId),
            false,
            "a non-synthetic co-part anchors the parent REGARDLESS of promotion (§4.6 row 3)",
        )
    })

    it("row 5 — an unclassified host-synthetic message is ordinary manageable content", async () => {
        const host = hostSynthetic("Continuing from a previous session.")
        const { messages, state, endRef } = compressConversation({ trailing: [host] })
        const r = await runCompress(state, messages, makeConfig(), "msg0000", endRef)
        assert.equal(r.ok, true, `compress threw: ${r.error}`)
        assert.equal(
            stagedCompress(state).manageableMessageIds.includes(host.info.id),
            true,
            "§3.1.3 default: visible and accounted, NOT covered by protectedUserMessages",
        )
    })

    it("row 6 — a RETRYABLE callback anchors: the pre-classification window is held closed", async () => {
        // The fast-callback race (§4.3): the callback has landed, its Task start is still in
        // flight in this snapshot. Before wave-end fix 4 this message was unprotected AND
        // unpromotable at once — it folded here with no promotion act, while `promote` refused
        // it. That inverts the CP's regime for the newest message in the session.
        const { messages, state, callbackId, fillerId } = compressConversation({
            status: "running",
        })
        const r = await runCompress(state, messages, makeConfig(), "msg0000", "msg0003")
        assert.equal(r.ok, true, `compress threw: ${r.error}`)
        const op = stagedCompress(state)
        assert.equal(op.manageableMessageIds.includes(callbackId), false, "must anchor")
        assert.equal(op.manageableMessageIds.includes(fillerId), true, "control: filler folded")
    })

    it("row 6 — the retryable hold has no promotion escape, because there is nothing to promote", async () => {
        // `allPromoted` is the widest grant ICM has, and it still must not release this: it
        // means every PROMOTABLE occurrence is promoted, and a retryable callback is not one —
        // `promote` refuses it for want of a validated witness and region tag.
        const { messages, state, callbackId, fillerId } = compressConversation({
            status: "running",
        })
        state.allPromoted = true
        const r = await runCompress(state, messages, makeConfig(), "msg0000", "msg0003")
        assert.equal(r.ok, true, `compress threw: ${r.error}`)
        assert.equal(stagedCompress(state).manageableMessageIds.includes(callbackId), false)
        assert.equal(
            stagedCompress(state).manageableMessageIds.includes(fillerId),
            true,
            "control: allPromoted did not simply anchor everything",
        )
    })

    it("POSITIVE CONTROL: the hold is TRANSIENT — the same fixture folds once the source finalizes", async () => {
        // The whole justification for an escape-less hold is that it lifts by itself. If a
        // finalized source did not fold on promotion, the branch would be a permanent refusal
        // wearing a transient's rationale — and this fixture is identical but for the status.
        const { messages, state, callbackRef, callbackId } = compressConversation()
        const config = makeConfig()
        await handlePromote(cmdCtx(state, config, messages, [callbackRef]))
        const r = await runCompress(state, messages, config, "msg0000", "msg0003")
        assert.equal(r.ok, true, `compress threw: ${r.error}`)
        assert.equal(stagedCompress(state).manageableMessageIds.includes(callbackId), true)
    })

    it("a preserve message ref outside the range is rejected, naming the ref", async () => {
        const { messages, state } = compressConversation()
        const r = await runCompress(state, messages, makeConfig(), "msg0000", "msg0003", [
            "msg0004",
        ])
        assert.equal(r.ok, false, "must reject")
        // CP-ctx-061 §4.1/§4.3 — EXACT body, not a substring pair. The thrown-error channel
        // already signals failure and preserve resolution precedes `stageOperation`, so the
        // retired `No changes applied` tail restated two facts the agent already held. Exact
        // equality is what proves the prefix, direction and queue-status text are all gone.
        // CP-ctx-087 C1: the out-of-range parent has its own body, naming the selected range
        // (preserve's bodies carry no compress-wide suffix).
        assert.equal(r.error, "preserve ref msg0004: its message is outside the range msg0000..msg0003")
    })
})

// ===========================================================================
// 5b. THE GRANT KEY IS INJECTIVE — at the surface where a collision would pay
//
// The unit pins live in `compressed-block-management.test.ts` beside the other
// key classes. This is the consequence, at the ONE read that acts on the key:
// a grant minted for callback A must not release callback B's Task hold.
//
// Why it needs its own section: a non-injective join is invisible everywhere
// else. Nothing iterates the grant and nothing parses a key back, so the ONLY
// observable of a collision is a message folding into a summary that should
// have anchored — which is precisely what this drives.
// ===========================================================================

describe("CP-040 §4.4 — one callback's grant never releases another's hold", () => {
    // The pair. Both pass host validation unchanged: `generateID` admits a caller-supplied ID on
    // `startsWith(prefix)` ALONE, with no charset constraint (`packages/core/src/id/id.ts:24-33`),
    // and the CLI import path persists it verbatim. These are admissible IDs, not fantasy ones.
    const B_MESSAGE = "msg_collide:prt_left"
    const B_PART = "prt_right"
    const A_MESSAGE = "msg_collide"
    const A_PART = "prt_left:prt_right"

    /** The compress fixture, re-identified so B is the colliding partner of A. */
    const collidingConversation = () => {
        const built = compressConversation()
        const callback = built.messages[3]
        callback.info.id = B_MESSAGE
        callback.parts[0].id = B_PART
        // Rebuild: `stateFor` maps refs from `info.id`, so it must run AFTER the re-identify.
        return { ...built, state: stateFor(built.messages), callbackId: B_MESSAGE }
    }

    it("FIXTURE GUARD: the chosen pair really did collide under the falsified join", () => {
        // Written out locally rather than imported, because the bare join is the model this
        // lane REFUTED — importing it would be importing the bug. If this guard ever goes
        // false the pair stopped being adversarial and every assertion below is vacuous.
        const bareJoin = (m: string, p: string, t: string) => `region:${m}:${p}:${t}`
        assert.equal(
            bareJoin(A_MESSAGE, A_PART, "task_result"),
            bareJoin(B_MESSAGE, B_PART, "task_result"),
            "the pair must be genuinely confusable, or this section proves nothing",
        )
        // And the production constructor separates exactly that pair.
        assert.notEqual(
            regionGrantKey(A_MESSAGE, A_PART, "task_result"),
            regionGrantKey(B_MESSAGE, B_PART, "task_result"),
        )
    })

    it("granting A leaves B anchored", async () => {
        const { messages, state, callbackId } = collidingConversation()
        const config = makeConfig()

        // A's grant, minted through the production constructor — the exact expression
        // `promoteAsyncCallbackMessage` adds for target A. A hand-written string would test a
        // guess at the key rather than the key.
        state.promotedCallIds.add(regionGrantKey(A_MESSAGE, A_PART, "task_result"))

        const r = await runCompress(state, messages, config, "msg0000", "msg0003")
        assert.equal(r.ok, true, `compress threw: ${r.error}`)
        assert.equal(
            stagedCompress(state).manageableMessageIds.includes(callbackId),
            false,
            "A's grant released B's Task hold — the collision reached the decision surface",
        )
    })

    it("POSITIVE CONTROL: granting B itself does release B", async () => {
        // Same fixture, same instrument, the key that IS B's. Without this, a compress path
        // that anchored everything unconditionally would satisfy the assertion above while
        // testing nothing — and an over-strict fix would look identical to a correct one.
        const { messages, state, callbackId } = collidingConversation()
        state.promotedCallIds.add(regionGrantKey(B_MESSAGE, B_PART, "task_result"))

        const r = await runCompress(state, messages, makeConfig(), "msg0000", "msg0003")
        assert.equal(r.ok, true, `compress threw: ${r.error}`)
        assert.equal(
            stagedCompress(state).manageableMessageIds.includes(callbackId),
            true,
            "B's own grant must still fold B, or the fix has broken the grant outright",
        )
    })
})

// ===========================================================================
// 6. DELIVERY AGE / STEP PROTECTION (4.4)
//
// "An async return's age begins at callback delivery, not at the earlier Task
// start." These pin the boundary explicitly rather than relying on AGED, so a
// change to the default cannot quietly move what is being asserted.
// ===========================================================================

describe("CP-040 4.4 - callback delivery age", () => {
    const PROT = 4 // defaultConfig.contextAwareness.stepProtection

    it("FIXTURE GUARD: the derived config's stepProtection is the boundary these tests assume", () => {
        assert.equal(
            makeConfig().contextAwareness.stepProtection,
            PROT,
            "if this moves, the boundary cases below are asserting the wrong number",
        )
    })

    it("age 0 - a callback delivered this step is NOT promotable", async () => {
        const { messages, state, callbackRef } = conversation(bytes("completed.plain"), {
            ageSteps: 0,
        })
        const config = makeConfig()
        const r: any = await handlePromote(cmdCtx(state, config, messages, [callbackRef]))
        assert.match(r.message, /delivered too recently/)
        assert.equal(state.promotedCallIds.size, 0, "no grant may be minted")
    })

    it("age stepProtection-1 - still held", async () => {
        const { messages, state, callbackRef } = conversation(bytes("completed.plain"), {
            ageSteps: PROT - 1,
        })
        const r: any = await handlePromote(cmdCtx(state, makeConfig(), messages, [callbackRef]))
        assert.match(r.message, /delivered too recently/)
        assert.equal(state.promotedCallIds.size, 0)
    })

    it("age stepProtection - the hold clears and the region is promotable", async () => {
        const { messages, state, callbackRef } = conversation(bytes("completed.plain"), {
            ageSteps: PROT,
        })
        const r: any = await handlePromote(cmdCtx(state, makeConfig(), messages, [callbackRef]))
        assert.doesNotMatch(r.message, /delivered too recently/)
        assert.equal(state.promotedCallIds.size, 1, "exactly one region grant")
    })

    it("the refusal is a HOLD, not a rejection - it says so, and mints nothing", async () => {
        // Distinct from the out-of-class and decline causes: those are permanent for that
        // target, this one clears by itself. An agent told "cannot" would re-issue or give up;
        // one told "clears on its own" waits. The text is the whole difference.
        const { messages, state, callbackRef } = conversation(bytes("completed.plain"), {
            ageSteps: 0,
        })
        const r: any = await handlePromote(cmdCtx(state, makeConfig(), messages, [callbackRef]))
        assert.match(r.message, /clears on its own/)
        assert.doesNotMatch(r.message, /exposes no promotable region/)
        // CP-ctx-087 C10 (T-10a): the region form, exactly - the complete result, its ref and region prefix
        // included; "no action needed" is gone.
        assert.equal(
            r.message,
            `Not promoted:\n${callbackRef}: its task_result region was delivered too recently to manage (0 steps ago). Step protection clears on its own, and promotion does not lift it.`,
        )
        assert.doesNotMatch(r.message, /no action needed/)
    })

    it("reset bypasses step protection (13.5.3), matching tool-output behaviour", async () => {
        const { messages, state, callbackRef } = conversation(bytes("completed.plain"), {
            ageSteps: 0,
        })
        state.resetActive = true
        const r: any = await handlePromote(cmdCtx(state, makeConfig(), messages, [callbackRef]))
        assert.doesNotMatch(r.message, /delivered too recently/)
        assert.equal(state.promotedCallIds.size, 1)
    })

    it("age is measured from DELIVERY, not from the earlier Task start", async () => {
        // The Task start sits two messages before the callback and carries its own step. If the
        // age were measured from it, this fixture would read one step older than it is - which
        // at exactly the boundary is the difference between held and promotable. Aged to
        // PROT-1 so a start-based measurement would read PROT and wrongly promote.
        const { messages, state, callbackRef } = conversation(bytes("completed.plain"), {
            ageSteps: PROT - 1,
        })
        const r: any = await handlePromote(cmdCtx(state, makeConfig(), messages, [callbackRef]))
        assert.match(r.message, /delivered too recently/, "a start-based age would have promoted")
    })

    it("one chronology: countSteps is exactly stepChronology.total", () => {
        const { messages, state } = conversation(bytes("completed.plain"))
        assert.equal(
            countSteps(state, messages, new Set<string>()),
            stepChronology(state, messages, new Set<string>()).total,
        )
    })
})

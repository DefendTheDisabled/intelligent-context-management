import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    createTestSessionState as createSessionState,
    TEST_ORDINARY_EPOCH,
} from "./ordinary-epoch-fixture.js"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

import { applyManagement, REMOVED_TOOL_OUTPUT_REPLACEMENT } from "../lib/messages/apply-management.js"
import {
    asyncRegionKey,
    asyncRegionWithholdingView,
    classifyAsyncCallbacks,
} from "../lib/messages/async-task-return.js"
import { buildOverflowRegionReplacementNotice } from "../lib/messages/overflow-protection.js"
import { executePruneOperation } from "../lib/tools/prune-shared.js"
import { createDistillTool } from "../lib/tools/distill.js"
import { installStagedQueue, isRegionPrune, prepareStagedQueue } from "../lib/state/staged-queue.js"
import { bindPreparedQueue } from "../lib/state/bind.js"
import { regionGrantKey } from "../lib/messages/utils.js"
import { countTokens } from "../lib/token-utils.js"
import { seedCurrentOutputRepresentation } from "./output-authority-fixtures.js"
import { applyDeclarations } from "./cp065-barrier-replica.js"

/**
 * CP-040 §4.5 (lane B5) — THE CANONICAL ASYNC-REGION WRITER, proved at the byte level.
 *
 * WHY THE ASSERTIONS HERE ARE BYTE ASSERTIONS ON THE RENDERED ARRAY, and not plan- or
 * accounting-level ones. Lane B3 measured what a plan-level proof is worth in this exact domain:
 * with `compileQueue`'s region arm removed, a region prune compiled `valid=true` with a real
 * draft, reported `finalSignedDelta=780`, and rendered `-780 tokens` — coherent at every layer
 * and false against the request, because `applyManagement` mutates only `part.type === "tool"`
 * parts while a region lives in the TEXT part of a synthetic user message. A test that asserted
 * the plan, the delta, or the notification would have passed throughout. Only "did these bytes
 * change" discriminates, so that is what this file asserts.
 *
 * THE EXPECTED BYTES ARE DERIVED INDEPENDENTLY. Production slices the region at offsets fixed by
 * the validated template match (`classification.bodyStart`/`bodyEnd`). The expectations below are
 * built by END-ANCHORED SEARCH over the same raw fixture instead — first `<task_result>`/
 * `<task_error>` opening, LAST closing tag. Two different derivations agreeing byte-for-byte is
 * evidence; an expectation computed from the implementation's own offsets would only prove the
 * code equals itself. The adversarial case is where the two methods could diverge and must not.
 *
 * The stub is asserted THROUGH THE CONSTANT, never as transcribed characters. THE RULE STANDS;
 * ITS STATED REASON WAS BACKWARDS AND IS CORRECTED HERE (2026-08-27 wave-end audit, S-4). This
 * said the rendered block shows an em-dash "while the constant carries an ASCII hyphen." The
 * constant carries **U+2014**, the em-dash — measured as UTF-8 `E2 80 94` / `[226,128,148]`
 * against opposite controls (U+2014 and U+002D, confirmed distinct). The hazard is the reverse
 * of the one described: U+2014 RENDERS as a visually identical hyphen in a console, which has
 * already misled two implementation lanes into "repairing" correct bytes to ASCII. Asserting
 * through the constant is what makes the question moot either way — which is why the practice
 * survives its own justification being wrong. Never settle this by reading a console render.
 *
 * Journal fixtures are constructed directly, as `region-persistence-v6.test.ts` does. NOTE the
 * original reason has expired: `compileQueue` no longer refuses region intents — **B5c** opened
 * that arm (`regionRevisionDraftsFor`), and this file now carries the end-to-end proof through
 * the real tool and the real queue rather than awaiting it.
 */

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

let seq = 0
const nextId = (prefix: string) => `${prefix}${String(++seq).padStart(20, "0")}`

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
}

const config: any = {
    manageNotification: "none",
    protectedFilePatterns: [],
    compactionAuto: false,
    contextAwareness: { enabled: true },
    tools: { settings: { protectedTools: [] } },
}

describe("CP065 H8 — canonical asynchronous products declare their ACTUAL text part", () => {
    for (const representation of [{ kind: "prune" } as const, { kind: "extract-distill", text: "DISTILLED H8 BODY" } as const]) {
        it(`${representation.kind} survives the declaration barrier; absent declarations restore raw bytes`, () => {
            const s = scene("completed.evidence_line", representation)
            const certified = structuredClone(s.messages)
            const declared = new Set<string>()
            applyManagement(s.state, noopLogger, config, s.messages, {}, ids => ids.forEach(id => declared.add(id)))
            assert.notEqual(s.rendered(), s.raw, "premise: actual canonical region write")
            assert.ok(declared.has(s.callbackPartId))
            assert.deepEqual(applyDeclarations(certified, s.messages, declared), s.messages)
            assert.deepEqual(applyDeclarations(certified, s.messages, new Set()), certified)
        })
    }
})

/* ------------------------------------------------------------------------------------------- *
 * The independent expectation — end-anchored search, never the production offsets.
 * ------------------------------------------------------------------------------------------- */

/** The body tag a fixture exposes, read off the raw bytes rather than assumed from the name. */
function tagOf(raw: string): "task_result" | "task_error" {
    return raw.includes("<task_result>") ? "task_result" : "task_error"
}

/**
 * Rebuild the callback part with `replacement` substituted for the region interior, deriving the
 * boundaries by first-opening / LAST-closing search. End-anchoring is what makes this correct for
 * the adversarial fixture, whose body contains a complete nested envelope: a lazy or greedy scan
 * for the first closing tag truncates there and produces a different — wrong — answer.
 */
function expectedSubstitution(raw: string, replacement: string): string {
    const tag = tagOf(raw)
    const open = `<${tag}>\n`
    // The closing anchor carries its OWN newline, and that detail is the grammar rather than a
    // fudge. The rendered form is `<task_result>\nBODY\n</task_result>`, so the newline before the
    // closing tag delimits the tag — it belongs to the envelope, not to the region. §4.5 puts it
    // exactly this way: "the tag is the boundary, not part of the region". A first draft of this
    // helper anchored on `</tag>` alone and disagreed with production by one byte; production was
    // right, and the disagreement is recorded here because it is the kind a later reader would
    // otherwise resolve the wrong way.
    const close = `\n</${tag}>`
    const start = raw.indexOf(open) + open.length
    const end = raw.lastIndexOf(close)
    assert.ok(start > open.length - 1 && end > start, "fixture does not carry the expected envelope")
    return raw.slice(0, start) + replacement + raw.slice(end)
}

/** The bytes outside the region — what §4.5 requires survive a body operation byte-identical. */
function envelopeOf(raw: string): { opening: string; openTag: string; closing: string } {
    const tag = tagOf(raw)
    return {
        opening: raw.slice(0, raw.indexOf("\n")),
        openTag: `<${tag}>`,
        closing: `</${tag}>\n</task>`,
    }
}

/* ------------------------------------------------------------------------------------------- *
 * Scenario — a real correlated episode, with the evidence taken FROM the classifier.
 * ------------------------------------------------------------------------------------------- */

const taskStartMessage = (callId: string): any => ({
    info: {
        id: nextId("msg_start"),
        role: "assistant",
        sessionID: PARENT,
        time: { created: 1_756_000_050_000 },
    },
    parts: [
        { id: nextId("prt_"), type: "step-start" },
        {
            id: nextId("prt_"),
            type: "tool",
            tool: "task",
            callID: callId,
            state: {
                status: "completed",
                input: { description: "run the analysis" },
                metadata: { background: true, sessionId: CHILD, jobId: CHILD, parentSessionId: PARENT },
                output: bytes("running.started"),
            },
        },
    ],
})

/** The assistant step carrying the authoring prune/extract-distill call the boundary resolves to. */
const authoringMessage = (partId: string, callId: string): any => ({
    info: {
        id: nextId("msg_authoring"),
        role: "assistant",
        sessionID: PARENT,
        time: { created: 1_756_000_200_000 },
    },
    parts: [
        { id: nextId("prt_"), type: "step-start" },
        { id: partId, type: "tool", tool: "prune", callID: callId, state: { status: "completed" } },
    ],
})

type Scene = {
    messages: any[]
    state: any
    callbackId: string
    callbackPartId: string
    raw: string
    key: string
    /** The rendered text of the callback part, read out of the array the provider would receive. */
    rendered: () => string
}

/**
 * Build a scene whose callback carries `fixtureName`, optionally with a committed region revision.
 *
 * The evidence — witness, hash and all — is taken FROM `classifyAsyncCallbacks` rather than
 * retyped, so the fixture cannot silently stop classifying while the test still passes.
 */
function scene(
    fixtureName: string,
    revisionRepresentation?: { kind: "extract-distill"; text: string } | { kind: "prune" },
): Scene {
    const raw = bytes(fixtureName)
    const callbackId = nextId("msg_callback")
    const callbackPartId = nextId("prt_cb")
    const authoringPartId = nextId("prt_auth")
    const authoringCallId = `toolu_auth${++seq}`

    const callback = {
        info: { id: callbackId, role: "user", sessionID: PARENT, time: { created: 1_756_000_100_000 } },
        parts: [{ id: callbackPartId, type: "text", synthetic: true, text: raw }],
    }
    const authoring = authoringMessage(authoringPartId, authoringCallId)
    const messages: any[] = [taskStartMessage(`toolu_start${++seq}`), callback, authoring]

    const outcome: any = classifyAsyncCallbacks(messages as any).get(callbackId)
    assert.equal(
        outcome?.kind,
        "classified",
        `fixture "${fixtureName}" did not classify — the test would prove nothing`,
    )

    const target = {
        kind: "async-task-return-region" as const,
        parentMessageId: callbackId,
        partId: callbackPartId,
        region: outcome.value.regionTag,
    }
    const key = asyncRegionKey(target)

    const state: any = createSessionState()
    state.manage.regionEvidence[key] = {
        target,
        witness: outcome.witness,
        sourceDescription: "run the analysis",
    }
    if (revisionRepresentation) {
        state.manage.regionRevisions[key] = [
            {
                representation: revisionRepresentation,
                commit: {
                    kind: "tool-call",
                    messageId: authoring.info.id,
                    partId: authoringPartId,
                    callId: authoringCallId,
                },
                authoredKey: {
                    messageOrdinal: 2,
                    messageCreatedAt: 1_756_000_200_000,
                    messageId: authoring.info.id,
                    partIndex: 1,
                    partId: authoringPartId,
                    callId: authoringCallId,
                },
                source: revisionRepresentation.kind === "prune" ? "prune" : "extract-distill",
            },
        ]
    }

    return {
        messages,
        state,
        callbackId,
        callbackPartId,
        raw,
        key,
        rendered: () => {
            const message = messages.find((m) => m.info.id === callbackId)
            assert.ok(message, "the callback message left the rendered array")
            const part = message.parts.find((p: any) => p.id === callbackPartId)
            assert.ok(part, "the callback part left the rendered message")
            return part.text as string
        },
    }
}

const render = (s: Scene) => applyManagement(s.state, noopLogger, config, s.messages as any)

/* ============================================================================================= *
 * 1. THE CENTRAL OBLIGATION — bytes actually move.
 * ============================================================================================= */

describe("CP-040 §4.5 — a committed region revision changes the rendered request", () => {
    it("THE PROOF: a prune revision rewrites the callback part, byte for byte", () => {
        const s = scene("completed.evidence_line", { kind: "prune" })

        // The falsifier for the phantom-saving defect: before the writer runs, the part is raw.
        assert.equal(s.rendered(), s.raw, "precondition — the part starts as the captured bytes")

        render(s)

        const expected = expectedSubstitution(s.raw, REMOVED_TOOL_OUTPUT_REPLACEMENT)
        assert.equal(s.rendered(), expected, "the rendered part is the exact substitution")

        // Stated separately and deliberately: this is the assertion that fails if the writer is
        // removed, and no plan-level or accounting-level assertion in this codebase would.
        assert.notEqual(s.rendered(), s.raw, "BYTES MOVED — the request the provider sees changed")
    })

    it("an extract-distill revision renders the authored body inside the same envelope", () => {
        const s = scene("completed.evidence_line", { kind: "extract-distill", text: "DISTILLED BODY" })
        render(s)
        assert.equal(s.rendered(), expectedSubstitution(s.raw, "DISTILLED BODY"))
    })

    it("no revision, no write — a region with evidence alone still renders raw", () => {
        const s = scene("completed.evidence_line")
        render(s)
        assert.equal(s.rendered(), s.raw, "an unrevised region is left exactly as the host wrote it")
    })
})

/* ============================================================================================= *
 * 1b. THE CONTENT-ALIASING DEFECT — a prune of the Task-start stub's OWN tool output.
 *
 * WHAT WENT WRONG AND WHY IT LOOKED CLOSED. Lane B5 correctly recognised that classification must
 * run over the conversation as the host recorded it, and captured `[...messages]` before
 * `filterCompressedRanges` rebuilt the array. A shallow array copy preserves message MEMBERSHIP
 * and shares part OBJECTS — so the copy defended against a compress that FOLDS the stub's message
 * and against nothing else. `removeManagedToolOutputs` runs two lines later and writes
 * `part.state.output` in place, straight through the "pre-filter" snapshot, and `finalized` reads
 * `state.output.startsWith(taskStartStubPrefix(...))`. `task` is not among the
 * `question | edit | write` tools that mutator skips, so pruning a promoted Task stub is an
 * ORDINARY reachable operation, not a corner.
 *
 * The consequence is provider-rendering lever failure, not target loss: the durable
 * `regionEvidence`/`regionRevisions` survive untouched, and a fresh storage read still resolves
 * them. But the callback renders its FULL RAW BODY while the agent's committed revision says
 * otherwise, and the next transform meets the same mutation — so management is defeated for as
 * long as the stub stays pruned.
 *
 * WHY EACH TEST CARRIES A MATCHED CONTROL. "The revision rendered" cannot on its own distinguish
 * the fix from a scene where the prune never mattered. Each case therefore runs ONE scene twice,
 * varying exactly one thing — WHEN the correlation verdict is taken — and asserts opposite
 * outcomes. The control's own premise is asserted rather than assumed: a verdict taken after the
 * mutation must actually fail to classify, or it would be testing nothing.
 * ============================================================================================= */

describe("CP-040 §4.5 — a pruned Task-start stub does not defeat the region writer", () => {
    /** The notification-owning stub's CallID, read off the scene rather than reconstructed. */
    const taskStartCallId = (s: Scene): string => {
        const part = s.messages[0].parts.find((p: any) => p.type === "tool" && p.tool === "task")
        assert.ok(part?.callID, "precondition — the scene carries a notification-owning Task stub")
        return part.callID
    }

    it("renders the committed revision when the stub's output is pruned in the same pass", () => {
        const s = scene("completed.evidence_line", { kind: "prune" })
        const stubCallId = taskStartCallId(s)

        // POSITIVE CONTROL, and it is not self-referential: the classifier — not this test's idea
        // of it — reports the scene classifiable while the stub is intact. Without this, a later
        // fixture drift that stopped the scene classifying would make the negative below pass for
        // the wrong reason.
        assert.equal(
            (classifyAsyncCallbacks(s.messages as any).get(s.callbackId) as any)?.kind,
            "classified",
            "precondition — the scene classifies while the stub carries its started bytes",
        )

        // The ordinary operation: the agent promoted the Task stub and pruned it. This is the
        // REAL mutator — `applyManagement` rewrites `state.output` itself — not a hand-written
        // replacement that might model the wrong bytes.
        seedCurrentOutputRepresentation(s.state, { callId: stubCallId })

        render(s)

        assert.equal(
            s.rendered(),
            expectedSubstitution(s.raw, REMOVED_TOOL_OUTPUT_REPLACEMENT),
            "the committed region revision still reaches the request",
        )
        assert.notEqual(s.rendered(), s.raw, "BYTES MOVED — the callback is not rendering raw")

        // The stub itself really was pruned in this pass, so the scene is the one it claims to be.
        const stub = s.messages[0].parts.find((p: any) => p.tool === "task")
        assert.equal(
            stub.state.output,
            REMOVED_TOOL_OUTPUT_REPLACEMENT,
            "premise — the correlation source's own output was replaced by this same render",
        )
    })

    it("CONTROL: a verdict taken after the mutation classifies nothing, and the region renders raw", () => {
        // THE DISCRIMINATOR. Identical scene, identical prune; the ONLY variable is when the
        // correlation verdict is taken. This is precisely what a shallow array copy delivered —
        // an array read after the mutators had written through it — so this arm reproduces the
        // defect through the public surface without reverting any code.
        const s = scene("completed.evidence_line", { kind: "prune" })
        const stub = s.messages[0].parts.find((p: any) => p.type === "tool" && p.tool === "task")
        const startedBytes = stub.state.output

        stub.state.output = REMOVED_TOOL_OUTPUT_REPLACEMENT
        const lateVerdict = classifyAsyncCallbacks(s.messages as any)
        stub.state.output = startedBytes // reverted, so the two arms differ in one thing only

        assert.notEqual(
            (lateVerdict.get(s.callbackId) as any)?.kind,
            "classified",
            "premise of this control — a post-mutation verdict genuinely loses the correlation",
        )

        seedCurrentOutputRepresentation(s.state, { callId: stub.callID })
        applyManagement(s.state, noopLogger, config, s.messages as any, {
            preManagementClassifications: lateVerdict,
        })

        assert.equal(
            s.rendered(),
            s.raw,
            "with the old timing the agent's committed revision never reaches the request",
        )
    })

    it("an extract-distill revision survives the same prune", () => {
        // The sibling representation, because a fix that reached only the prune arm would be a
        // split rule of exactly the kind this change exists to remove.
        const s = scene("completed.evidence_line", { kind: "extract-distill", text: "DISTILLED BODY" })
        seedCurrentOutputRepresentation(s.state, { callId: taskStartCallId(s) })
        render(s)
        assert.equal(s.rendered(), expectedSubstitution(s.raw, "DISTILLED BODY"))
    })

    it("the durable record is untouched either way — this was lever failure, not target loss", () => {
        // Bounds the claim. The defect never lost the evidence; it lost the ability to render it.
        // Asserting this stops a later reader treating the fix as recovery of destroyed state.
        const s = scene("completed.evidence_line", { kind: "prune" })
        seedCurrentOutputRepresentation(s.state, { callId: taskStartCallId(s) })
        render(s)
        assert.ok(s.state.manage.regionEvidence[s.key], "evidence survives")
        assert.equal(s.state.manage.regionRevisions[s.key].length, 1, "and so does the revision")
    })
})

/* ============================================================================================= *
 * 2. ENVELOPE PRESERVATION — §4.5's goldens, across all three terminal states.
 * ============================================================================================= */

describe("CP-040 §4.5 — the envelope survives a body operation byte-identical", () => {
    for (const [label, fixtureName] of [
        ["completed", "completed.evidence_line"],
        ["error", "error.E1_classified"],
        ["cancelled", "cancelled.plain"],
    ] as const) {
        it(`state="${label}": opening line, body tags and </task> are unchanged`, () => {
            const s = scene(fixtureName, { kind: "prune" })
            const env = envelopeOf(s.raw)
            render(s)
            const out = s.rendered()

            assert.ok(
                out.startsWith(`${env.opening}\n${env.openTag}\n`),
                "the <task id=… state=…> line and the opening body tag are byte-identical",
            )
            assert.ok(out.endsWith(env.closing), "the closing body tag and </task> are byte-identical")
            assert.ok(
                out.includes(`state="${label}"`),
                "the state attribute is preserved exactly as rendered",
            )
        })
    }

    it("the child SessionID stays retrievable on the envelope after a prune", () => {
        const s = scene("completed.evidence_line", { kind: "prune" })
        render(s)
        assert.ok(
            s.rendered().includes(`id="${CHILD}"`),
            "the id attribute is what keeps a pruned callback recoverable",
        )
    })

    it("interior content IS removed — asserted, not inferred from envelope survival", () => {
        const s = scene("completed.evidence_line", { kind: "prune" })
        assert.ok(s.raw.includes("task_evidence="), "precondition — the fixture carries an evidence line")
        render(s)
        assert.ok(
            !s.rendered().includes("task_evidence="),
            "a task_evidence= line is INTERIOR (§3.2) and goes with the body",
        )
        assert.ok(s.rendered().includes(REMOVED_TOOL_OUTPUT_REPLACEMENT), "the stub replaced it")
    })
})

/* ============================================================================================= *
 * 3. THE REGION IS NOT FOUND BY SCANNING FOR ITS TAG (§12.2, §4.3).
 * ============================================================================================= */

describe("CP-040 §4.3 — body content steers no boundary", () => {
    it("a body containing a complete nested envelope is substituted end-anchored, not at its first closing tag", () => {
        const s = scene("completed.adversarial_body", { kind: "prune" })
        assert.ok(
            s.raw.includes(`id="ses_fake0000000000000000000000000000"`),
            "precondition — the fixture body carries a lookalike envelope",
        )
        render(s)

        // The independent end-anchored expectation. A tag-scanning implementation stops at the
        // FIRST `</task_result>` and leaves the lookalike behind; this asserts it does not.
        assert.equal(s.rendered(), expectedSubstitution(s.raw, REMOVED_TOOL_OUTPUT_REPLACEMENT))
        assert.ok(
            !s.rendered().includes("ses_fake0000000000000000000000000000"),
            "the nested lookalike was interior and went with the body",
        )
        assert.ok(
            !s.rendered().includes(`task_evidence={"task_id":"spoof"}`),
            "a fabricated evidence line inside the body steered nothing",
        )
    })
})

/* ============================================================================================= *
 * 4. FAIL-CLOSED — the target must still BE the target (lane B4's F1 gap).
 * ============================================================================================= */

describe("CP-040 §3.5.1 — a stored body cannot migrate onto changed bytes", () => {
    it("THE DISCRIMINATOR: the commit boundary survives, the target bytes changed — and the write is refused", () => {
        const s = scene("completed.evidence_line", { kind: "prune" })

        // The authoring message is untouched, so `commitSurvives` — the ONLY thing the
        // materializer consults when selecting a revision — still answers true. If corroboration
        // were absent, the stored prune would replay over the text below.
        const callback = s.messages.find((m) => m.info.id === s.callbackId)
        callback.parts[0].text = s.raw.replace(
            "Task child returned",
            "ENTIRELY DIFFERENT CONTENT returned",
        )
        const changed = callback.parts[0].text

        render(s)

        assert.equal(
            s.rendered(),
            changed,
            "the changed bytes are left exactly as found — no stored body was replayed onto them",
        )
        assert.ok(
            !s.rendered().includes(REMOVED_TOOL_OUTPUT_REPLACEMENT),
            "quarantine means nothing is written, not that something safer is written",
        )
    })

    it("a revision whose commit boundary is gone is not applied either", () => {
        const s = scene("completed.evidence_line", { kind: "prune" })
        // Drop the authoring message: `commitSurvives` now answers false, so no revision is
        // selected and the region materializes raw. This is the OTHER gate, and both must hold.
        s.messages.splice(
            s.messages.findIndex((m) => String(m.info.id).startsWith("msg_authoring")),
            1,
        )
        render(s)
        assert.equal(s.rendered(), s.raw, "an unanchored revision leaves the callback raw")
    })
})

/* ============================================================================================= *
 * 5. IDEMPOTENCE — no envelope nesting on a repeated transform (§12.2 "offset applied twice").
 * ============================================================================================= */

describe("CP-040 B5 — END TO END: agent ref → real tool → real compile → bind → install → bytes", () => {
    const REGION_REF = "msg0002-task_result"

    const toolConfig: any = {
        manageNotification: "none",
        manageNotificationType: "chat",
        protectedFilePatterns: [],
        protectedUserMessages: true,
        compactionAuto: false,
        stepProtection: { enabled: false, steps: 4 },
        commands: { enabled: true, protectedTools: [] },
        contextAwareness: {
            enabled: true,
            hardFloor: { enabled: false, retentionPct: 0.5 },
            stepProtection: 0,
            promotion: { enabled: true },
        },
        tools: {
            settings: { protectedTools: [] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: [] },
            prune: { permission: "allow" },
        },
    }

    /** No pre-written journal anywhere: everything below is produced by the real machinery. */
    function e2eScene() {
        const raw = bytes("completed.evidence_line")
        const human = {
            info: { id: nextId("msg_human"), role: "user", sessionID: PARENT, time: { created: 1 } },
            parts: [{ id: nextId("prt_"), type: "text", text: "THE ACTUAL INSTRUCTION" }],
        }
        const start = taskStartMessage(`toolu_start${++seq}`)
        const callbackId = nextId("msg_callback")
        const callbackPartId = nextId("prt_cb")
        const callback = {
            info: {
                id: callbackId,
                role: "user",
                sessionID: PARENT,
                time: { created: 1_756_000_100_000 },
            },
            parts: [{ id: callbackPartId, type: "text", synthetic: true, text: raw }],
        }
        const authoringPartId = nextId("prt_auth")
        const authoringCallId = `toolu_auth${++seq}`
        const authoring = authoringMessage(authoringPartId, authoringCallId)
        const messages: any[] = [human, start, callback, authoring]

        const state: any = createSessionState()
        state.contextAwareness.managementPhaseActive = true
        state.contextAwareness.lastTokenCount = 800
        state.contextAwareness.usableCapacity = 1_000
        state.modelContextLimit = 1_000
        state.modelInputLimit = 1_000
        state.managementEntryTokenCount = 800
        state.messageRefs.byRef.set("msg0002", callbackId)
        state.manageableIdMapFrozen = true
        // `allPromoted` means every PROMOTABLE occurrence; a region enters reach by being
        // promotable, through the ONE grant datum co-homed at `regionGrantKey`.
        state.promotedCallIds.add(regionGrantKey(callbackId, callbackPartId, "task_result"))

        return { messages, state, callbackId, callbackPartId, raw, authoring, authoringPartId, authoringCallId }
    }

    it("THE FULL CHAIN: a promoted region ref pruned through the real tool changes the request", async () => {
        const s = e2eScene()

        // Preconditions, stated so a failure below names its own cause rather than surfacing as
        // an opaque "no message with that ref".
        assert.equal(s.state.messageRefs.byRef.get("msg0002"), s.callbackId, "the ref is seeded")
        assert.equal(
            classifyAsyncCallbacks(s.messages as any).get(s.callbackId)?.kind,
            "classified",
            "the callback classifies in this scene",
        )

        // 1. STAGE — through the real body tool, from the ref an agent would actually type.
        await executePruneOperation(
            {
                client: {
                    session: { messages: async () => ({ data: s.messages }), prompt: async () => {} },
                    tui: { showToast: async () => {} },
                },
                config: toolConfig,
                workingDirectory: "",
                logger: noopLogger,
                getState: () => s.state,
            } as any,
            // TWO DELIBERATE CHOICES, and both were learned the hard way.
            //
            // `messageID` is the AUTHORING message, not a blank. §2.14's authored key resolves
            // against the assistant step carrying this prune call. For every counted/
            // record-producing tool kind, `compileQueue` requires one — a draft without it is
            // unorderable, so bind refuses the whole queue and returns null. The body-tool suites
            // pass a blank because they assert STAGING only; an end-to-end commit cannot.
            //
            // `sessionID` is NULL on purpose, which looks wrong for an end-to-end test and is not.
            // `executePruneOperation` calls `ensureSessionInitialized(state, sessionId, ...)`,
            // which early-returns only when `state.sessionId === sessionId`. A fresh
            // `createSessionState()` carries `sessionId: null`, so passing a real one instead
            // takes the `restoreFromPersistence` branch — which REPLACES `state.messageRefs` and
            // wipes the `msg0002` seed this scene depends on, surfacing as an opaque "no message
            // with that ref". Null matches, returns early, and leaves the seed intact. Every
            // region body-tool suite in this repo passes null for the same reason.
            { sessionID: null as any, messageID: s.authoring.info.id },
            [REGION_REF],
            "noise",
            "Prune",
        )

        assert.equal(s.state.stagedOps.length, 1, "the tool staged exactly one operation")
        assert.ok(isRegionPrune(s.state.stagedOps[0]), "and it is a region prune, not a call-ID one")

        // 2. COMPILE + BIND + INSTALL — the real path, with a real tool-call boundary.
        const prepared = prepareStagedQueue(s.state, s.messages as any, noopLogger)
        const bound = bindPreparedQueue({
            state: s.state,
            messages: s.messages as any,
            prepared,
            currency: {
                ordinaryCounterId: "provider-usage",
                ordinaryCounterEpoch: TEST_ORDINARY_EPOCH,
                reading: { kind: "provider-reading" },
                overflowCounterId: "overflow-o200k",
                provider: "openai",
                model: "gpt-5.5",
                tokenizer: "o200k",
            } as any,
            commitBoundary: {
                kind: "tool-call",
                messageId: s.authoring.info.id,
                partId: s.authoringPartId,
                callId: s.authoringCallId,
            },
            countSummaryTokens: (summary: string) => countTokens(summary),
            path: "execute-management",
            logger: noopLogger,
        })
        assert.ok(bound, "the queue bound — compileQueue's region arm is open")
        installStagedQueue(s.state, prepared, bound)

        // 3. THE DURABLE GRAPH — proves the draft survived compile and reached install. This is
        //    the half B3/B4 built; on its own it is exactly the coherent-but-false state lane B3
        //    measured, which is why it is asserted as an intermediate and not as the result.
        const keys = Object.keys(s.state.manage.regionRevisions)
        assert.equal(keys.length, 1, "one region revision was installed")
        assert.equal(s.state.manage.regionRevisions[keys[0]].length, 1)
        assert.equal(s.state.manage.regionRevisions[keys[0]][0].representation.kind, "prune")
        assert.ok(s.state.manage.regionEvidence[keys[0]], "with its durable target evidence beside it")

        // 4. THE RESULT — bytes, on the array the provider would receive.
        const partBefore = s.messages
            .find((m) => m.info.id === s.callbackId)!
            .parts.find((p: any) => p.id === s.callbackPartId)!
        assert.equal(partBefore.text, s.raw, "nothing has touched the request yet")

        applyManagement(s.state, noopLogger, config, s.messages as any)

        const partAfter = s.messages
            .find((m) => m.info.id === s.callbackId)!
            .parts.find((p: any) => p.id === s.callbackPartId)!
        assert.equal(
            partAfter.text,
            expectedSubstitution(s.raw, REMOVED_TOOL_OUTPUT_REPLACEMENT),
            "the full chain rendered the exact substitution",
        )
        assert.notEqual(partAfter.text, s.raw, "BYTES MOVED, end to end")
    })
})

describe("CP-040 §12.2 — a second application in one process nests nothing", () => {
    it("re-rendering the same array leaves the already-written part unchanged", () => {
        const s = scene("completed.evidence_line", { kind: "prune" })
        render(s)
        const once = s.rendered()

        render(s)
        const twice = s.rendered()

        assert.equal(twice, once, "the second pass is a no-op")
        assert.equal(
            twice.split("<task_result>").length - 1,
            1,
            "exactly one opening body tag — the envelope was not nested inside itself",
        )
        assert.equal(
            twice.split(REMOVED_TOOL_OUTPUT_REPLACEMENT).length - 1,
            1,
            "exactly one stub — the substitution was not applied to its own output",
        )
    })
})

/* ============================================================================================= *
 * CP-040 §4.7 (DR-7, lane B7) — THE WITHHOLDING VIEW IS WIRED, not a hard-coded empty constant.
 *
 * What the placeholder cost, stated as the thing these tests would have been unable to catch:
 * `apply-management` passed `EMPTY_REGION_WITHHOLDING` — two literally empty sets — so the
 * materializer's `overflow-withheld` and `storage-only` arms were UNREACHABLE from the canonical
 * writer no matter what ICM's withholding state said. A withheld region would have gone on having
 * its stored body written into the request, which is the one thing withholding exists to stop.
 *
 * Nothing populates the state until B7's routing lands. That does NOT make this vacuous: the
 * state is populated directly here, which is exactly what the routing will do, and the assertion
 * discriminates — reverting the view to an empty constant kills it.
 * ============================================================================================= */

describe("CP-040 §4.7 — a withheld region is bodyless to the canonical writer", () => {
    it("CONTROL: without the withholding key, the prune revision is written", () => {
        const s = scene("completed.evidence_line", { kind: "prune" })
        render(s)
        assert.equal(
            s.rendered(),
            expectedSubstitution(s.raw, REMOVED_TOOL_OUTPUT_REPLACEMENT),
            "control — the same scene writes when nothing is withheld",
        )
    })

    it("with the key in `overflowWithheldRegionKeys`, the writer defers and the part stays raw", () => {
        const s = scene("completed.evidence_line", { kind: "prune" })
        s.state.overflowWithheldRegionKeys.add(s.key)

        render(s)

        // The observable of `bodyless`: the stored body is NOT replayed into the request. B7's
        // routing then replaces the interior with the R3 notice through its own presentation arm;
        // what this lane owes is that the writer consults the state at all.
        assert.equal(s.rendered(), s.raw, "no stored body was written over a withheld region")
        assert.notEqual(
            s.rendered(),
            expectedSubstitution(s.raw, REMOVED_TOOL_OUTPUT_REPLACEMENT),
            "and specifically NOT the write the control produced",
        )
    })

    it("the key is matched exactly — a different region's key withholds nothing", () => {
        const s = scene("completed.evidence_line", { kind: "prune" })
        s.state.overflowWithheldRegionKeys.add("some-other-region-key")

        render(s)
        assert.equal(
            s.rendered(),
            expectedSubstitution(s.raw, REMOVED_TOOL_OUTPUT_REPLACEMENT),
            "an unrelated key must not suppress an unrelated write",
        )
    })

    it("the view carries ONE set — the `storage-only` companion was retired, not reserved (DR-7)", () => {
        const view = asyncRegionWithholdingView(new Set(["k"]))
        assert.equal(view.withheldRegionKeys.has("k" as any), true)
        // B7b's determination, pinned so a successor cannot re-add the set without meeting it.
        // DR-7 fixes every region candidate at the `storage-only` TIER, so the only non-arbitrary
        // population rule for a second set is "every region" — which would make every region
        // permanently bodyless. `storage-only` survives in `AsyncRegionBodylessReason` (CP-040
        // §3.5.1's declared union) as reserved vocabulary that cannot be mis-wired.
        assert.deepEqual(
            Object.keys(view),
            ["withheldRegionKeys"],
            "a second withholding set is a mis-wiring hazard with no coherent producer",
        )
    })
})

/* ============================================================================================= *
 * CP-040 §4.7 — the R3 region notice. §4.7 calls the distinct opener "an explicit prompt ruling
 * ... requiring exact-string tests", so these assert whole strings, not substrings.
 * ============================================================================================= */

describe("CP-040 §4.7 — the withheld-task-return notice", () => {
    const entry = {
        parentSessionId: "ses_parent99",
        parentMessageId: "msg_cb42",
        partId: "prt_cb42",
        region: "task_result",
        childSessionId: "ses_child77",
        estimatedTokens: 12_400,
    }

    it("renders the completed template exactly", () => {
        assert.equal(
            buildOverflowRegionReplacementNotice(entry),
            `[ICM withheld this task return — including it would have pushed your request past the model input limit]
The subagent call completed; the exact callback body remains saved in parent session ses_parent99.
Callback: message msg_cb42 · part prt_cb42 · Withheld: ~12K tokens
Task transcript: ses_child77 (when available)
Do not re-run this to recover it — it may duplicate completed work. To recover the exact returned body, read the saved callback in parent session storage. To inspect the subagent transcript, read session ses_child77, or keep working without it.`,
        )
    })

    it("renders the error template exactly — only line 2 differs", () => {
        const failed = buildOverflowRegionReplacementNotice({ ...entry, region: "task_error" })
        assert.equal(
            failed,
            `[ICM withheld this task return — including it would have pushed your request past the model input limit]
The subagent call failed; the exact callback error body remains saved in parent session ses_parent99.
Callback: message msg_cb42 · part prt_cb42 · Withheld: ~12K tokens
Task transcript: ses_child77 (when available)
Do not re-run this to recover it — it may duplicate completed work. To recover the exact returned body, read the saved callback in parent session storage. To inspect the subagent transcript, read session ses_child77, or keep working without it.`,
        )

        // The two templates differ in EXACTLY one line — asserted, so a future edit to the shared
        // body cannot silently fork them.
        const completed = buildOverflowRegionReplacementNotice(entry).split("\n")
        const failedLines = failed.split("\n")
        assert.equal(failedLines.length, completed.length)
        const differing = failedLines.filter((line, i) => line !== completed[i])
        assert.equal(differing.length, 1, "one line differs")
        assert.match(differing[0], /^The subagent call failed;/)
    })

    it("opens with `this task return`, never `this tool output` — the §4.7 ruling", () => {
        const notice = buildOverflowRegionReplacementNotice(entry)
        assert.match(notice, /^\[ICM withheld this task return —/)
        assert.equal(
            notice.includes("this tool output"),
            false,
            "the generic R3 opener names a ToolPart; the managed object here is not one",
        )
    })

    it("names the PARENT callback as the exact-body source and the child only as transcript", () => {
        const notice = buildOverflowRegionReplacementNotice(entry)
        // Load-bearing rather than pedantic: source does not guarantee a background error string
        // exists as child-session text, so pointing at the child for the exact body would
        // sometimes send the reader where the bytes are not.
        assert.match(notice, /exact callback body remains saved in parent session ses_parent99/)
        assert.match(notice, /read the saved callback in parent session storage/)
        assert.match(notice, /Task transcript: ses_child77 \(when available\)/)
    })
})

/* ============================================================================================= *
 * CP-ctx-057 C3 — THE JOINED CHAIN.
 *
 * Both halves of this already existed, separately. The B5 describe above proves a region record
 * can be PRODUCED by the real machinery; the §3.5.1 describe proves the canonical writer refuses
 * a stored body whose target bytes have changed. What neither establishes — and what C3's new
 * consumer assumptions actually rest on — is that the two AGREE when joined: that the record the
 * production path really writes is the record C3's evidence check really reads, and that both
 * body tools then refuse it.
 *
 * So nothing here is hand-written into `regionEvidence` or `regionRevisions`. A real body tool
 * stages, the real compiler compiles, the real binder binds, the real installer installs — and
 * only then do the callback bytes change underneath the record that was produced.
 * ============================================================================================= */

describe("CP-ctx-057 C3 — a produced region record, then changed callback bytes", () => {
    const REGION_REF = "msg0002-task_result"

    const bodyConfig: any = {
        manageNotification: "none",
        manageNotificationType: "chat",
        protectedFilePatterns: [],
        protectedUserMessages: true,
        compactionAuto: false,
        stepProtection: { enabled: false, steps: 4 },
        commands: { enabled: true, protectedTools: [] },
        contextAwareness: {
            enabled: true,
            hardFloor: { enabled: false, retentionPct: 0.5 },
            stepProtection: 0,
            promotion: { enabled: true },
        },
        tools: {
            settings: { protectedTools: [] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: [] },
            prune: { permission: "allow" },
        },
    }

    /**
     * The authoring step, parameterised by tool name.
     *
     * The shared `authoringMessage` helper hardcodes `tool: "prune"`, which is fine for its own
     * callers and wrong here: authored-key resolution finds the tool part BY NAME, so an
     * extract-distill operation authored against a `prune` part has no key, and `compileQueue`
     * refuses the whole queue as unorderable. The distill leg would then fail at bind for a
     * reason that has nothing to do with what it is testing.
     */
    const authoringFor = (toolName: string, partId: string, callId: string): any => ({
        info: {
            id: nextId("msg_authoring"),
            role: "assistant",
            sessionID: PARENT,
            time: { created: 1_756_000_200_000 },
        },
        parts: [
            { id: nextId("prt_"), type: "step-start" },
            { id: partId, type: "tool", tool: toolName, callID: callId, state: { status: "completed" } },
        ],
    })

    function joinedScene(authoringTool: "prune" | "extract-distill") {
        const raw = bytes("completed.evidence_line")
        const human = {
            info: { id: nextId("msg_human"), role: "user", sessionID: PARENT, time: { created: 1 } },
            parts: [{ id: nextId("prt_"), type: "text", text: "THE ACTUAL INSTRUCTION" }],
        }
        const start = taskStartMessage(`toolu_start${++seq}`)
        const callbackId = nextId("msg_callback")
        const callbackPartId = nextId("prt_cb")
        const callback = {
            info: {
                id: callbackId,
                role: "user",
                sessionID: PARENT,
                time: { created: 1_756_000_100_000 },
            },
            parts: [{ id: callbackPartId, type: "text", synthetic: true, text: raw }],
        }
        const authoringPartId = nextId("prt_auth")
        const authoringCallId = `toolu_auth${++seq}`
        const authoring = authoringFor(authoringTool, authoringPartId, authoringCallId)
        const messages: any[] = [human, start, callback, authoring]

        const state: any = createSessionState()
        state.contextAwareness.managementPhaseActive = true
        state.contextAwareness.lastTokenCount = 800
        state.contextAwareness.usableCapacity = 1_000
        state.modelContextLimit = 1_000
        state.modelInputLimit = 1_000
        state.managementEntryTokenCount = 800
        state.messageRefs.byRef.set("msg0002", callbackId)
        state.manageableIdMapFrozen = true
        state.promotedCallIds.add(regionGrantKey(callbackId, callbackPartId, "task_result"))

        return { messages, state, callbackId, callbackPartId, raw, authoring, authoringPartId, authoringCallId }
    }

    /**
     * `client.session.messages` IS the storage read C3 reuses — `distill.ts` and
     * `prune-shared.ts` both build their one per-call context from it. So handing the tools a
     * DIFFERENT array here is exactly how "the storage-read callback body changed" is expressed;
     * there is no second read to intercept.
     */
    const ctxFor = (state: any, storage: any[]): any => ({
        client: {
            session: { messages: async () => ({ data: storage }), prompt: async () => {} },
            tui: { showToast: async () => {} },
        },
        config: bodyConfig,
        workingDirectory: "",
        logger: noopLogger,
        getState: () => state,
    })

    const stagePrune = async (state: any, storage: any[], authoringId: string) => {
        try {
            return (await executePruneOperation(
                ctxFor(state, storage),
                { sessionID: null as any, messageID: authoringId },
                [REGION_REF],
                "noise",
                "Prune",
            )) as unknown as string
        } catch (e: any) {
            return String(e?.message ?? e)
        }
    }

    const stageDistill = async (state: any, storage: any[], authoringId: string) => {
        const tool = createDistillTool(ctxFor(state, storage)) as any
        try {
            return (await tool.execute(
                { targets: [{ id: REGION_REF, distillation: "a distilled account of the return" }] },
                { sessionID: null as any, messageID: authoringId },
            )) as string
        } catch (e: any) {
            return String(e?.message ?? e)
        }
    }

    /** Stage through a real tool, then compile → bind → install through the real machinery. */
    async function produce(form: "prune" | "extract-distill") {
        const s = joinedScene(form)

        assert.equal(
            classifyAsyncCallbacks(s.messages as any).get(s.callbackId)?.kind,
            "classified",
            "FIXTURE PRECONDITION: the callback classifies before anything is staged",
        )

        const staged =
            form === "prune"
                ? await stagePrune(s.state, s.messages, s.authoring.info.id)
                : await stageDistill(s.state, s.messages, s.authoring.info.id)

        assert.equal(
            s.state.stagedOps.length,
            1,
            `the real ${form} tool staged one operation (returned: ${staged})`,
        )

        const prepared = prepareStagedQueue(s.state, s.messages as any, noopLogger)
        const bound = bindPreparedQueue({
            state: s.state,
            messages: s.messages as any,
            prepared,
            currency: {
                ordinaryCounterId: "provider-usage",
                ordinaryCounterEpoch: TEST_ORDINARY_EPOCH,
                reading: { kind: "provider-reading" },
                overflowCounterId: "overflow-o200k",
                provider: "openai",
                model: "gpt-5.5",
                tokenizer: "o200k",
            } as any,
            commitBoundary: {
                kind: "tool-call",
                messageId: s.authoring.info.id,
                partId: s.authoringPartId,
                callId: s.authoringCallId,
            },
            countSummaryTokens: (summary: string) => countTokens(summary),
            path: "execute-management",
            logger: noopLogger,
        })
        assert.ok(bound, `the ${form} queue bound`)
        installStagedQueue(s.state, prepared, bound)

        // PRECONDITIONS on the PRODUCED graph. If these ever fail, the rest of this describe is
        // asserting against an empty record and would pass for the wrong reason.
        const keys = Object.keys(s.state.manage.regionRevisions)
        assert.equal(keys.length, 1, "exactly one region revision was produced")
        assert.equal(
            s.state.manage.regionRevisions[keys[0]][0].representation.kind,
            form === "prune" ? "prune" : "extract-distill",
            "and it carries the form the tool actually staged",
        )
        assert.ok(s.state.manage.regionEvidence[keys[0]], "with its evidence produced beside it")
        assert.ok(
            s.messages.some((m) => m.info.id === s.state.manage.regionRevisions[keys[0]][0].commit.messageId),
            "the revision's authoring commit names a message that is genuinely present — a commit " +
                "whose author is absent is inert, and an inert revision proves nothing downstream",
        )

        return { ...s, key: keys[0] }
    }

    /**
     * Change ONLY the region interior, on a copy of the storage array.
     *
     * `expectedSubstitution` rebuilds the body inside the SAME envelope, so classification stays
     * valid and the PartID never moves. That is what makes this a byte-drift control rather than
     * a "different target" control — the slot is the same slot, and only its content disagrees.
     */
    function withChangedBody(s: any) {
        const storage = structuredClone(s.messages)
        const message = storage.find((m: any) => m.info.id === s.callbackId)
        const part = message.parts.find((p: any) => p.id === s.callbackPartId)
        part.text = expectedSubstitution(s.raw, "THE CALLBACK BODY IS DIFFERENT NOW")
        assert.notEqual(part.text, s.raw, "FIXTURE PRECONDITION: the bytes genuinely changed")
        assert.equal(
            classifyAsyncCallbacks(storage as any).get(s.callbackId)?.kind,
            "classified",
            "FIXTURE PRECONDITION: it still classifies, so this is drift and not malformation",
        )
        return storage
    }

    const graphSnapshot = (state: any) =>
        JSON.stringify({
            evidence: state.manage.regionEvidence,
            revisions: state.manage.regionRevisions,
        })

    for (const form of ["prune", "extract-distill"] as const) {
        describe(`stored form: ${form}`, () => {
            it("the writer leaves the changed raw bytes exactly as they are", async () => {
                const s = await produce(form)
                const storage = withChangedBody(s)
                const changed = storage
                    .find((m: any) => m.info.id === s.callbackId)!
                    .parts.find((p: any) => p.id === s.callbackPartId)!.text

                applyManagement(s.state, noopLogger, bodyConfig, storage as any)

                const after = storage
                    .find((m: any) => m.info.id === s.callbackId)!
                    .parts.find((p: any) => p.id === s.callbackPartId)!.text
                assert.equal(
                    after,
                    changed,
                    "the canonical writer declined the contradicted record and wrote nothing",
                )
            })

            it("POSITIVE CONTROL: with the bytes unchanged, neither tool gives the integrity refusal", async () => {
                // Without this, the refusal case below could pass for the wrong reason. The
                // scene carries a grant, a frozen ID map and a promoted region, and a refusal
                // arising from ANY of those would look identical at the assertion. Running the
                // same two tools over the SAME produced record with the bytes left alone is what
                // makes the drift the operative cause rather than an assumed one.
                const s = await produce(form)

                for (const [label, run] of [
                    ["prune", stagePrune],
                    ["extract-distill", stageDistill],
                ] as const) {
                    const result = await run(s.state, s.messages, s.authoring.info.id)
                    assert.equal(
                        result.includes("stored record no longer matches its content"),
                        false,
                        `${label} did not refuse matching bytes (got: ${result})`,
                    )
                }
            })

            it("both body tools refuse the ref, stage nothing, and leave the graph untouched", async () => {
                const s = await produce(form)
                const before = graphSnapshot(s.state)
                const stagedBefore = s.state.stagedOps.length
                const storage = withChangedBody(s)

                for (const [label, run] of [
                    ["prune", stagePrune],
                    ["extract-distill", stageDistill],
                ] as const) {
                    const result = await run(s.state, storage, s.authoring.info.id)

                    // Asserted on ASCII substrings rather than the literal template: that string
                    // carries a U+2014 em-dash, and a console-rendered copy of it would be a
                    // hyphen — an assertion that silently never matches.
                    assert.ok(
                        result.includes(REGION_REF),
                        `${label} named the ref it refused (got: ${result})`,
                    )
                    assert.ok(
                        result.includes("stored record no longer matches its content"),
                        `${label} gave the integrity refusal, not some other rejection (got: ${result})`,
                    )
                    assert.equal(
                        s.state.stagedOps.length,
                        stagedBefore,
                        `${label} staged nothing`,
                    )
                }

                assert.equal(
                    graphSnapshot(s.state),
                    before,
                    "evidence and prior journal rows are byte-identical — a refused operation " +
                        "cannot remint the slot's shared evidence over retained history",
                )
            })
        })
    }

    /**
     * BODYLESS PRECEDENCE — the arm of the integrity check that had no discriminating test.
     *
     * `regionEvidenceContradicted` returns `false` for an `absent` or `bodyless` active region
     * BEFORE it looks at evidence at all. Every other C3 test passes an empty evidence store, so
     * deleting that arm changes nothing in them and the guard reads as decoration.
     *
     * The confusable case is the one below: a region that is genuinely bodyless AND whose stored
     * evidence is genuinely contradicted. Without the guard, C3 would answer `integrity-mismatch`
     * and destroy the precise reason the agent needs — a withheld region is not a corrupted one,
     * and telling the agent its record is quarantined when the body was merely withheld sends it
     * to the wrong remedy.
     *
     * The guard does not branch on WHICH bodyless reason, so one genuinely-driven cause exercises
     * it completely. `overflow-withheld` is chosen because `state.overflowWithheldRegionKeys` is
     * a real state field the production context builder reads
     * (`target-classification.ts` → `asyncRegionWithholdingView`), rather than a hand-built view.
     */
    it("BODYLESS PRECEDENCE: a withheld region keeps its own cause even when its evidence is contradicted", async () => {
        const s = await produce("prune")
        const storage = withChangedBody(s)

        // PREMISE, asserted rather than assumed: this exact fixture DOES contradict. Without it
        // the assertion below would hold trivially — for want of a contradiction, not for want
        // of the guard — and the test would pass while proving nothing.
        const contradicted = await stagePrune(s.state, storage, s.authoring.info.id)
        assert.ok(
            contradicted.includes("stored record no longer matches its content"),
            `PREMISE: the changed bytes really do contradict the stored record (got: ${contradicted})`,
        )

        // Now make it bodyless, INDEPENDENTLY of the contradiction, which stays exactly as it was.
        s.state.overflowWithheldRegionKeys.add(s.key)

        const result = await stagePrune(s.state, storage, s.authoring.info.id)
        assert.equal(
            result.includes("stored record no longer matches its content"),
            false,
            `the bodyless cause wins — there is no body to operate on, so integrity is never ` +
                `the question (got: ${result})`,
        )
    })
})

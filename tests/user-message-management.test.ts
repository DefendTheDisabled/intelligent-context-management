/**
 * CP-037 — user-message management (Wave 3).
 *
 * Covers the CP's §8 specs: the class predicate (T-7, T-11), message-level promotion and the
 * current-turn refusal (T-3, T-5), the single-grant fold and its lifetime (T-2, T-4, T-4b), the
 * promotion-aware compress veto (T-1), `allPromoted`'s reach (T-8), the validation-time
 * current-turn floor on the reset path (T-6b), the compress-only property (C-5), and the
 * unchanged `protectedUserMessages: false` configuration (T-10).
 *
 * T-6 IS implemented. An earlier form of this header recorded it as unwitnessed — that was
 * false, and the witness is B-1's: OpenCode revert cleanup removes the then-current message
 * without invoking compaction, so neither grant nor queue is cleared, and an attachment-only
 * all-synthetic next prompt is skipped by `getLastUserMessage`, leaving an earlier promoted
 * message current with a compression already staged against it. C-4 remains required
 * independently, because it guards the reset path where nothing is promoted per message, and is
 * pinned by T-6b.
 *
 * B-1F then established that the fix has to reach FURTHER than B-1's first implementation did.
 * Excluding the message from the flat candidate is not enough: bind recompiles the staged
 * operation into the exact compression record that replay treats as authority, so the exclusion
 * has to happen once, upstream, and flow into every representation AND both accounting
 * currencies.
 *
 * The last two sections cover that in TWO DIFFERENT REFERENCE CLASSES, and the labels are exact
 * because loose ones are what went wrong twice here:
 *
 *   - `B-1F — exclusion reaches the journal record...` enters at the SHARED PRODUCTION CORE:
 *     `prepareStagedQueue`, `bindPreparedQueue`, `installStagedQueue`, `projectPostInstallState`,
 *     and `applyManagement` for rendered consequences. That is the machinery both callers run,
 *     and it is where a test calling `applyStagedQueue` — a wrapper with no production caller —
 *     could see nothing, which is how the original four-test witness passed while both real
 *     paths were still broken.
 *
 *   - `B-1F — the exported production CALLERS...` enters at `createExecuteTool` and
 *     `applyQueueOnOverflowPreflight` themselves. "Shared core used by production" is NOT
 *     "production caller exercised", and the caller-to-core edge is unguarded by the section
 *     above; each block states what it is measured to catch.
 */
import { describe, it, before, after } from "node:test"
import assert from "node:assert/strict"
import { TEST_ORDINARY_EPOCH, TEST_ORDINARY_READING, establishTestAcceptedReading } from "./ordinary-epoch-fixture.js"
import { createTestSessionState as createRawSessionState } from "./ordinary-epoch-fixture.js"
import { handlePromote } from "../lib/commands/promote.js"
import { createCompressTool, measureMessageTokensFor } from "../lib/tools/compress.js"
import { projectPostInstallState } from "../lib/tools/execute.js"
import { bindPreparedQueue } from "../lib/state/bind.js"
import {
    capturePreApplyEvidence,
    qualifiesForCapacityEvidence,
} from "../lib/state/reset-eligibility.js"
import {
    applyManagement,
    deriveCurrentCompressionSnapshot,
} from "../lib/messages/apply-management.js"
import {
    __setPhysicalWriteForTests,
    snapshotPersistedSessionState,
} from "../lib/state/persistence.js"
import {
    getInstructionBeingExecuted,
    isIcmGeneratedMessage,
    isIcmTurnBoundaryMessage,
    isIgnoredUserMessage,
    isUserAuthoredMessage,
    isVisibleHostUserMessage,
    messageGrantKey,
} from "../lib/messages/utils.js"
import { exitManagementPhase } from "../lib/state/phase-lifecycle.js"
import { resetOnCompaction } from "../lib/state/utils.js"
import { renderSystemPrompt, loadPrompt } from "../lib/prompts/index.js"
import {
    applyStagedQueue,
    installStagedQueue,
    prepareDegradedCommitCandidate,
    prepareStagedQueue,
    resolveAuthoredKey,
    stageOperation,
    valueQueueApplication,
} from "../lib/state/staged-queue.js"
import { createExecuteTool } from "../lib/tools/execute.js"
import { applyQueueOnOverflowPreflight } from "../lib/hooks.js"
import { getLastUserMessage } from "../lib/shared-utils.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"
import { rm } from "node:fs/promises"
import { tmpdir } from "os"
import { join } from "node:path"
import { withLegacyProtection } from "./legacy-protection-fixture.js"

// STORAGE ISOLATION — DEFENCE IN DEPTH here, not a repair. This file was already isolated by a
// stronger mechanism: `__setPhysicalWriteForTests` stubs the writer itself (below), so nothing
// reaches the filesystem at all. The env is set anyway so that a path which bypasses the injected
// writer — a direct `deleteSessionState`, a directory creation, a read — cannot reach the
// operator's live deployed corpus either. Rationale and the per-call resolution that makes a
// top-level assignment sufficient: `persistence.ts`, `storageBase()`.
const TEST_XDG = join(tmpdir(), `icm-usermsg-${process.pid}-${Date.now()}`)
// DELIBERATELY NOT RESTORED in the hook — see `storageBase()`. A restore hands the live path
// back during `saveSessionState`'s await, and the fire-and-forget write lands in the real corpus
// anyway.
process.env.XDG_DATA_HOME = TEST_XDG
after(async () => {
    await rm(TEST_XDG, { recursive: true, force: true })
})

const SES = "ses_cp037"

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
}

before(() => __setPhysicalWriteForTests(async () => {}))
after(() => __setPhysicalWriteForTests(null))

/**
 * DERIVED from `defaultConfig`, not mirrored by hand (see `cli-gating.test.ts` for the full
 * statement of why). The top-level `overrides` spread is preserved with its original shallow
 * semantics — every caller in this file passes a top-level key.
 *
 * Only GENUINE divergences from the shipped default are assigned. The predecessor literal
 * additionally restated `manageNotification`, `manageNotificationType`, `protectedFilePatterns`,
 * `protectedUserMessages`, every `thresholds`/`accumulationInterval`/`hardFloor`/`promotion`/
 * `reset` value, `sunsetSteps`, `modeAutoThreshold`, the three tool permission blocks, top-level
 * `stepProtection` and `hostPermissions` — all byte-identical to the default — while OMITTING
 * `overflowProtection`, `statusInjection`, `positionHints`, `capacityListRefresh`,
 * `manageableListCap`, `topologyAtCheckpoint`, `agentOverrides`, `debug`, `snapshots` and
 * `snapshotRetention`. The omissions are the latent throw this conversion retires.
 *
 * `protectedUserMessages` is this file's SUBJECT and is no longer written here: the default is
 * already `true`, and the cases that need `false` pass it through `overrides`.
 */
function makeConfig(overrides: any = {}): any {
    const config: any = withLegacyProtection(deepCloneConfig(defaultConfig))
    // EVERY assignment below diverges from the shipped default, and every one was
    // mutation-tested during the conversion: NONE is observed by any assertion in this file —
    // reverting `stepProtection` to 4, widening `protectedTools` back to the shipped seven,
    // restoring `commands.protectedTools`, or flipping `compactionAuto` each leaves all 80
    // tests green. They are preserved anyway: a test-integrity conversion must not change what
    // a fixture means, and non-observation today is not evidence of irrelevance. The evidence
    // is recorded here rather than a rationale, because the rationale that stood here first was
    // written before it was checked and the check did not support it.
    config.contextAwareness.mode = "optimize"
    config.contextAwareness.stepProtection = 0
    // Narrower than the shipped seven — carried over from the predecessor literal.
    config.tools.settings.protectedTools = ["task", "write", "edit", "question"]
    config.commands.protectedTools = []
    // NOT supplied by `defaultConfig` — it carries no such key — but genuinely consumed by
    // `lib/` (`hooks.ts`, `shared-utils.ts`, `enrollment.ts`, `config.ts`), so it must be set
    // explicitly rather than inherited. Verified before keeping: a `defaultConfig` key sweep
    // says "absent", which is a DIFFERENT question from "unread", and only the second would
    // have justified dropping it.
    config.compactionAuto = false
    return { ...config, ...overrides }
}

// --- message builders -------------------------------------------------------
// Deliberately explicit about `.ignored` / `.synthetic`, because the whole class boundary is
// defined by those two flags and a builder that hid them could not exercise it (check #3).

const authoredPart = (text = "AUTHORED INSTRUCTION ".repeat(40)): any => ({ type: "text", text })
const syntheticPart = (text = "MACHINE EXPANSION ".repeat(40)): any => ({
    type: "text",
    text,
    synthetic: true,
})
const ignoredPart = (text = "DROPPED ".repeat(40)): any => ({ type: "text", text, ignored: true })

/**
 * The `agent`/`model` pair a stored `SessionV1.User` carries. FIXTURE FAITHFULNESS, not
 * decoration (CP-040 DR-1): `getLastUserMessage` now asks `isIcmTurnBoundaryMessage`, which
 * requires both, and all TEN sites that persist a `SessionV1.User` carry them (verified at
 * `d8c23abcb`; corrected from five at CP-040 DD-7 Revision 14, where "constructions" was itself
 * the misleading word — two of the ten mint no literal `role` and a constructor-shaped search
 * cannot see them). A user fixture without them is a message production never emits.
 */
const PROMPT_FIELDS = {
    agent: "build",
    model: { providerID: "anthropic", modelID: "claude-opus-5" },
}

function userMsg(id: string, parts: any[], created = 100): any {
    return {
        info: { id, sessionID: SES, role: "user", time: { created }, ...PROMPT_FIELDS },
        parts,
    }
}

/**
 * A user message with NO prompt-driving fields — used only where the absence is the subject.
 *
 * Kept as an explicit builder rather than as `userMsg`'s default: the faithful shape should be
 * what a test gets without asking, so a fixture that exercises the unfaithful one has to say so.
 */
function bareUserMsg(id: string, parts: any[], created = 100): any {
    return { info: { id, sessionID: SES, role: "user", time: { created } }, parts }
}
function asstMsg(id: string, parts: any[], created = 200): any {
    return { info: { id, sessionID: SES, role: "assistant", time: { created } }, parts }
}
function taskPart(callID: string): any {
    return {
        type: "tool",
        callID,
        tool: "task",
        state: { status: "completed", input: {}, output: "SUBAGENT RETURN ".repeat(80) },
    }
}

/**
 * Assigns `msgNNNN` refs positionally, mirroring what `assignMessageRefs` produces for a raw
 * snapshot, so range resolution addresses the same messages the agent would.
 */
function stateFor(messages: any[], config: any = makeConfig()): any {
    const state: any = createRawSessionState()
    state.sessionId = SES
    state.agentName = "test-agent"
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.lastTokenCount = 8_000
    state.contextAwareness.lastUsagePct = 80
    state.contextAwareness.usableCapacity = 10_000
    state.modelContextLimit = 10_000
    state.modelInputLimit = 10_000
    state.managementEntryTokenCount = 8_000
    messages.forEach((m, i) => {
        const ref = `msg${String(i).padStart(4, "0")}`
        state.messageRefs.byRef.set(ref, m.info.id)
        state.messageRefs.byRawId.set(m.info.id, ref)
    })
    void config
    return state
}

const cmdCtx = (state: any, config: any, messages: any[], args: string[]): any => ({
    client: {},
    state,
    config,
    logger: noopLogger,
    sessionId: SES,
    messages,
    args,
})

function makeClient(messages: any[]): any {
    return {
        session: {
            messages: async () => ({ data: messages }),
            prompt: async () => {},
        },
        tui: { showToast: async () => {} },
    }
}

function toolCtx(state: any, messages: any[], config: any): any {
    return {
        client: makeClient(messages),
        config,
        workingDirectory: "",
        logger: noopLogger,
        getState: () => state,
    }
}

async function runCompress(
    state: any,
    messages: any[],
    config: any,
    startId: string,
    endId: string,
    /**
     * The authoring message, when the test needs the staged operation to carry a §2.14 authored
     * key. OMITTED BY DEFAULT so every pre-existing caller is unchanged: without it
     * `resolveAuthoredKey` returns null, the op stages keyless, and `compileQueue` fails closed
     * — which is fine for tests that never bind, and fatal for tests that must. The B-1F
     * production-path suite supplies it and asserts `bound !== null` as a fixture guard, because
     * a silently degrading bind would assert nothing about the record it exists to check.
     */
    messageID?: string,
): Promise<{ ok: boolean; error?: string; result?: string }> {
    const tool = createCompressTool(toolCtx(state, messages, config)) as any
    try {
        const result = await tool.execute(
            {
                topic: "Range Summary",
                content: { startId, endId, summary: "a short consolidated summary of the range" },
            },
            // The sessionID must MATCH `state.sessionId`. `ensureSessionInitialized` returns
            // early only on a match; on a mismatch it calls `resetSessionState`, which clears
            // `promotedCallIds` and `allPromoted` — silently erasing the very grant these tests
            // exist to observe. Production always matches, so a mismatched fixture asserts
            // against a state production never reaches.
            { sessionID: SES as any, messageID, ask: async () => {} } as any,
        )
        return { ok: true, result }
    } catch (error: any) {
        return { ok: false, error: error?.message ?? String(error) }
    }
}

const stagedCompress = (state: any): any => state.stagedOps.find((op: any) => op.tool === "compress")

/**
 * The standing conversation for the compress tests.
 *
 * The shape is load-bearing, not incidental: an EARLIER user-authored message (the promotion
 * target) and a LATER one (the turn being executed). A single-user-message fixture would make
 * the target itself the current turn, so C-4 would refuse every case and the suite could not
 * distinguish "veto worked" from "current-turn floor fired" (check #3 — a fixture that cannot
 * exercise the capability it names).
 */
function conversation(): any[] {
    return [
        userMsg("u_first", [authoredPart()], 100),
        asstMsg("a1", [{ type: "text", text: "FIRST REPLY ".repeat(60) }], 200),
        asstMsg("a2", [{ type: "text", text: "SECOND REPLY ".repeat(60) }], 300),
        userMsg("u_current", [authoredPart("THE LIVE INSTRUCTION ".repeat(40))], 400),
    ]
}
// msg0000 = u_first · msg0001 = a1 · msg0002 = a2 · msg0003 = u_current

// ===========================================================================
// §3.2 — the class predicate
// ===========================================================================

describe("CP-037 §3.2 — isUserAuthoredMessage: the class boundary", () => {
    it("T-11: TRUE for a mixed @file-bearing message carrying one authored part", () => {
        const msg = userMsg("u_mixed", [
            authoredPart("read this file please"),
            syntheticPart("Called the Read tool with the following input: ..."),
            { type: "file", filename: "x.md" },
        ])
        assert.equal(isUserAuthoredMessage(msg), true)
    })

    it("T-11: FALSE for an all-synthetic async Task callback", () => {
        const callback = userMsg("u_task_cb", [
            syntheticPart("<task_result>child finished</task_result>"),
            syntheticPart("<summary>done</summary>"),
        ])
        assert.equal(isUserAuthoredMessage(callback), false)
        // A-6 REWRITE (CP-040 §3.1). This asserted `isIgnoredUserMessage(callback) === true`,
        // under a comment claiming the callback "is already dropped from every compress range by
        // `resolveRange`'s isIgnoredUserMessage filter, so it never reaches the veto at all".
        //
        // BOTH halves are superseded, and the comment was ALREADY false before this commit: lane
        // 4a routed `resolveRange` to `isVisibleHostUserMessage`, so a host callback IS admitted
        // to ranges today. CP-040 §3.1 then redefines `isIgnoredUserMessage` to ask ownership
        // directly, so it stops claiming the callback at all.
        //
        // What survives is the assertion above it, and that is the real guarantee: the callback
        // is not user-authored, so the protected-user class does not cover it. It is ordinary
        // message-scale manageable content held by Task-name protection until promoted — the
        // §3.1.3 default — rather than content ICM cannot see.
        assert.equal(isIgnoredUserMessage(callback), false, "ownership is asked directly now")
        assert.equal(isIcmGeneratedMessage(callback), false, "and this host callback is not ICM's")
    })

    it("T-7/T-11: FALSE for ICM-owned U1/U2 and compress-summary carriers", () => {
        const u1 = userMsg("msg_icm_summary_aaaaaaaaaaaaaaaa", [syntheticPart("[context: ...]")])
        assert.equal(isIcmGeneratedMessage(u1), true)
        assert.equal(isUserAuthoredMessage(u1), false)
    })

    it("T-11: FALSE for an empty message and for an all-ignored one", () => {
        assert.equal(isUserAuthoredMessage(userMsg("u_empty", [])), false)
        assert.equal(isUserAuthoredMessage(userMsg("u_gone", [ignoredPart()])), false)
    })

    it("FALSE for an assistant message, whatever its parts", () => {
        assert.equal(isUserAuthoredMessage(asstMsg("a_x", [authoredPart()])), false)
    })

    it("keys on info.id, NOT on parts — with a control proving the ID is what decided it", () => {
        // An ICM-generated message whose part is NOT flagged synthetic still classifies as
        // ICM-owned. This is the inversion hazard §3.2 names: presentation parts carry the
        // HOST's messageID, so a parts-based ownership test would misread a tagged host
        // message. Only an ID-keyed test gets this right.
        const icmOwned = userMsg("msg_icm_summary_deadbeefdeadbeef", [authoredPart("block text")])
        assert.equal(isUserAuthoredMessage(icmOwned), false, "ICM-owned despite an authored part")

        // CONTROL (check #17 — the comparison must be able to fail): the SAME parts under a
        // host ID do classify as authored, so the ID, not the part shape, is the discriminator.
        const hostTwin = userMsg("msg_host_01", [authoredPart("block text")])
        assert.equal(isUserAuthoredMessage(hostTwin), true, "same parts, host ID → authored")
    })

    it("DISCLOSED RESIDUAL (§10.1): a HOST message carrying a well-formed ICM ID IS owned", () => {
        // THIS IS NOT A NON-FORGEABILITY TEST. It is the opposite, and CP-040 §10.1 says so in
        // terms: "Assert that outcome POSITIVELY … the fixture's job is to pin the accepted
        // residual so it stays visible, not to claim a rejection the mechanism does not make.
        // A test named or commented as proving non-forgeability would be false and must not be
        // written."
        //
        // WHY THE REJECTION IS UNAVAILABLE. OpenCode validates `MessageID` with
        // `Schema.isStartsWith("msg")` ALONE and accepts caller-supplied message IDs, so a
        // genuine host-persisted user instruction can carry this exact shape. Revision 9
        // required this case to be REJECTED, via a construction-time registry; §3.1 withdrew
        // that mechanism — it is a state-lookup form, structurally EMPTY at the six consumers
        // that ask outside the transform — and placed the residual inside DD-10B's already
        // declared cooperative-plugin trust boundary: the plugin chain, ACP, and a public
        // prompt caller with session access. No new class of trusted actor.
        //
        // WHY IT IS PINNED HERE. The 2026-08-27 wave-end fidelity audit ran precisely this
        // probe and reported it a BLOCKER, reading the stale V-1 invariant (since corrected)
        // as a live requirement. An unpinned accepted residual reads as an undiscovered defect
        // every time someone rediscovers it. This fixture is the disclosure.
        const forged = userMsg("msg_icm_summary_0123456789abcdef", [
            authoredPart("a genuine user instruction"),
        ])
        assert.equal(isIcmGeneratedMessage(forged), true, "OWNED — the residual, asserted positively")
        assert.equal(isVisibleHostUserMessage(forged), false, "so ICM cannot see it")
        assert.equal(isUserAuthoredMessage(forged), false, "so its authorship is not protected")
        assert.equal(isIgnoredUserMessage(forged), true, "so every ICM selector skips it")

        // CONTROL A (the instrument can return the other answer): identical parts under an
        // ordinary host ID classify the opposite way on all four predicates.
        const hostTwin = userMsg("msg_0123456789abcdef", [authoredPart("a genuine user instruction")])
        assert.equal(isIcmGeneratedMessage(hostTwin), false)
        assert.equal(isVisibleHostUserMessage(hostTwin), true)
        assert.equal(isUserAuthoredMessage(hostTwin), true)
        assert.equal(isIgnoredUserMessage(hostTwin), false)

        // CONTROL B — the residual's BREADTH, and the reason a narrower shape check would not
        // close it. The predicate keys on the PREFIX, not on the 16-hex form `generateStableId`
        // mints, so a suffix that could never be minted is owned just the same. This is the
        // audit's literal probe string, kept verbatim.
        const unmintable = userMsg("msg_icm_summary_host_supplied", [authoredPart("host text")])
        assert.equal(isIcmGeneratedMessage(unmintable), true, "prefix-keyed, not shape-keyed")
    })

    it("is NARROWER than !isIgnoredUserMessage — the delta is deliberate and pinned", () => {
        // §3.2 calls the predicate the "precise negation" of `allIgnored || allSynthetic`. It is
        // not: this message is neither all-ignored nor all-synthetic, yet holds no part that is
        // BOTH un-ignored and un-synthetic. The narrower reading is the one implemented — such a
        // message carries no live authored part — and the divergence is pinned here so it can
        // never become an accident.
        const mixed = userMsg("u_no_live_part", [ignoredPart(), syntheticPart()])
        assert.equal(isIgnoredUserMessage(mixed), false, "not all-ignored, not all-synthetic")
        assert.equal(isUserAuthoredMessage(mixed), false, "yet no part is neither-flag")

        // CONTROL: add one clean part and the two agree again.
        const withLive = userMsg("u_live", [ignoredPart(), syntheticPart(), authoredPart()])
        assert.equal(isIgnoredUserMessage(withLive), false)
        assert.equal(isUserAuthoredMessage(withLive), true)
    })
})

// ===========================================================================
// C-2 — promotion
// ===========================================================================

describe("CP-037 C-2 — `promote msgNNNN` reaches a user-authored message", () => {
    it("T-3: promotes the MESSAGE, writing the msg: key into the one existing grant", async () => {
        const messages = conversation()
        const state = stateFor(messages)
        const config = makeConfig()

        const result = await handlePromote(cmdCtx(state, config, messages, ["msg0000"]))

        assert.equal(result.success, true)
        assert.match(result.message, /user-authored message/)
        assert.equal(state.promotedCallIds.has(messageGrantKey("u_first")), true)
        // §3.3 / C-1: no second store, and no new field to initialize or clear.
        assert.equal(state.promotedCallIds.size, 1, "the grant is one datum")
        assert.equal((state as any).promotedMessageIds, undefined, "no parallel store exists")
    })

    it("T-3: still promotes TOOL PARTS when the message is not user-authored", async () => {
        // The callID must leave at least 6 characters after `extractFragment` strips the
        // `toolu_` provider prefix, or the compound ref this path mints (`msgNNNN-<fragment>`)
        // falls below the 6-8 char floor in `parseCompoundRef` and resolves to nothing.
        // Fixture sizing is itself a claim (check #3).
        const TASK_CALL = "toolu_task1abc"
        const messages = [
            userMsg("u_first", [authoredPart()], 100),
            asstMsg("a_task", [taskPart(TASK_CALL)], 200),
            userMsg("u_current", [authoredPart()], 400),
        ]
        const state = stateFor(messages)
        state.toolParameters.set(TASK_CALL, {
            tool: "task",
            parameters: {},
            status: "completed",
            step: 0,
            tokenCount: 300,
        })
        const config = makeConfig()

        const result = await handlePromote(cmdCtx(state, config, messages, ["msg0001"]))

        assert.equal(result.success, true, result.message)
        assert.equal(state.promotedCallIds.has(TASK_CALL), true, "tool-part path unchanged")
        assert.equal(state.promotedCallIds.has(messageGrantKey("a_task")), false, "no message key")
    })

    it("T-5: refuses the instruction currently being executed, and states the reason", async () => {
        const messages = conversation()
        const state = stateFor(messages)

        const result = await handlePromote(cmdCtx(state, makeConfig(), messages, ["msg0003"]))

        assert.equal(result.success, false)
        assert.match(result.message, /currently executing/)
        assert.equal(state.promotedCallIds.has(messageGrantKey("u_current")), false)

        // CONTROL: the refusal is about WHICH message, not about user messages in general —
        // the earlier one promotes through the identical call.
        const ok = await handlePromote(cmdCtx(state, makeConfig(), messages, ["msg0000"]))
        assert.equal(ok.success, true, ok.message)
    })

    it("reports already-eligible on a repeat promotion", async () => {
        const messages = conversation()
        const state = stateFor(messages)
        const config = makeConfig()

        await handlePromote(cmdCtx(state, config, messages, ["msg0000"]))
        const again = await handlePromote(cmdCtx(state, config, messages, ["msg0000"]))

        assert.equal(again.success, false)
        assert.match(again.message, /already eligible/)
        assert.equal(state.promotedCallIds.size, 1, "no duplicate grant")
    })

    it("C-5: a promoted message never enters manageableIdMap — it is compress-only", async () => {
        const messages = conversation()
        const state = stateFor(messages)

        await handlePromote(cmdCtx(state, makeConfig(), messages, ["msg0000"]))

        assert.equal(state.manageableIdMap.size, 0, "no message entry leaks into the map")
        for (const key of state.manageableIdMap.keys()) {
            assert.equal(String(key).startsWith("msg:"), false)
        }
    })

    it("T-10: under protectedUserMessages:false, promotion falls through to today's behavior", async () => {
        const messages = conversation()
        const state = stateFor(messages)
        const config = makeConfig({ protectedUserMessages: false })

        const result = await handlePromote(cmdCtx(state, config, messages, ["msg0000"]))

        // Exactly as today: a user message carries no promotable tool parts, so the tool-part
        // path reports that. No grant is written, because none would buy anything — the veto's
        // first conjunct is already false.
        assert.equal(result.success, false)
        assert.match(result.message, /no promotable tool parts/)
        assert.equal(state.promotedCallIds.size, 0)
    })
})

// ===========================================================================
// §3.3 — the single grant and its lifetime
// ===========================================================================

describe("CP-037 §3.3 — the message grant is a key INSIDE the one grant", () => {
    it("T-2: both key variants coexist, and a msg: key is inert at the callID reads", async () => {
        const messages = [
            userMsg("u_first", [authoredPart()], 100),
            asstMsg("a_task", [taskPart("toolu_protected")], 200),
            asstMsg("a2", [{ type: "text", text: "REPLY ".repeat(60) }], 300),
            userMsg("u_current", [authoredPart()], 400),
        ]
        const state = stateFor(messages)
        state.toolParameters.set("toolu_protected", {
            tool: "task",
            parameters: {},
            status: "completed",
            step: 0,
            tokenCount: 300,
        })
        const config = makeConfig()

        await handlePromote(cmdCtx(state, config, messages, ["msg0000"]))
        state.promotedCallIds.add("toolu_other")

        assert.equal(state.promotedCallIds.has(messageGrantKey("u_first")), true)
        assert.equal(state.promotedCallIds.has("toolu_other"), true)
        assert.equal(state.promotedCallIds.size, 2, "one set, two key variants")

        // The behavioral half: the message grant must NOT promote the protected task return
        // sharing the range. If a msg: key were read as a callID grant anywhere, the task would
        // lose its protection here.
        await runCompress(state, messages, config, "msg0000", "msg0002")
        const op = stagedCompress(state)
        assert.ok(op, "compress staged")
        assert.equal(
            op.manageableMessageIds.includes("a_task"),
            false,
            "the protected task return keeps its message — the msg: key did not reach it",
        )
    })

    it("T-4: the msg: grant clears on management-phase exit", async () => {
        const messages = conversation()
        const state = stateFor(messages)
        await handlePromote(cmdCtx(state, makeConfig(), messages, ["msg0000"]))
        assert.equal(state.promotedCallIds.size, 1)

        exitManagementPhase(state)

        assert.equal(state.promotedCallIds.size, 0, "phase-local, by construction")
    })

    it("T-4: the msg: grant is absent from persisted state", async () => {
        const messages = conversation()
        const state = stateFor(messages)
        await handlePromote(cmdCtx(state, makeConfig(), messages, ["msg0000"]))

        const persisted = JSON.stringify(snapshotPersistedSessionState(state))

        assert.equal(persisted.includes("msg:"), false, "no message grant reaches disk")
        assert.equal(persisted.includes("u_first"), false)
    })

    it("T-4b: the msg: grant does not survive resetOnCompaction()", async () => {
        const messages = conversation()
        const state = stateFor(messages)
        await handlePromote(cmdCtx(state, makeConfig(), messages, ["msg0000"]))
        assert.equal(state.promotedCallIds.size, 1)

        // The boundary the WITHDRAWN parallel store leaked across (§4.1). Under the fold it
        // passes by construction — there is no second datum to forget — and this pins it.
        resetOnCompaction(state, noopLogger)

        assert.equal(state.promotedCallIds.size, 0)
        assert.equal(state.allPromoted, false)
    })

    it("T-4: cannot survive restore or fork — it is absent from the shape both consume", async () => {
        const messages = conversation()
        const state = stateFor(messages)
        state.contextAwareness.managementCycleCount = 7
        await handlePromote(cmdCtx(state, makeConfig(), messages, ["msg0000"]))
        assert.equal(state.promotedCallIds.size, 1)

        // Restore rehydrates a PersistedSessionState and `remapForkedState(source:
        // PersistedSessionState, …)` remaps one, so the decisive property for BOTH paths is
        // that the grant never enters that shape. Pinning it here covers the CP's "survives
        // neither restore nor fork" without constructing a fork fixture, because there is no
        // route by which either could read a field that was never written.
        const snapshot: any = snapshotPersistedSessionState(state)

        assert.equal(JSON.stringify(snapshot).includes("msg:"), false, "no grant key persists")
        assert.equal("promotedCallIds" in snapshot, false, "the grant is not a persisted field")

        // CONTROL: this IS a real snapshot of THIS state — it carries a live value set above —
        // so the absence asserted is the field being unpersisted, not an empty snapshot.
        assert.equal(
            snapshot.session.contextAwareness?.managementCycleCount,
            7,
            "the snapshot captured live state",
        )
    })

    it("T-9: a promoted user message's tokens are COUNTED, not just selected", async () => {
        const messages = conversation()
        const config = makeConfig()

        const bare = stateFor(messages)
        await runCompress(bare, messages, config, "msg0000", "msg0002")
        const unpromoted = stagedCompress(bare)

        const granted = stateFor(messages)
        await handlePromote(cmdCtx(granted, config, messages, ["msg0000"]))
        await runCompress(granted, messages, config, "msg0000", "msg0002")
        const promoted = stagedCompress(granted)

        assert.ok(unpromoted && promoted, "both ranges staged")
        assert.equal(unpromoted.manageableMessageIds.includes("u_first"), false)
        assert.equal(promoted.manageableMessageIds.includes("u_first"), true)

        // The property worth pinning: SELECTING the message must also COUNT it. A regression
        // that removed the message but omitted it from the estimate would under-report savings
        // silently — the accounting and the removal set would disagree with nothing to catch it.
        assert.ok(
            promoted.plannedDelta > unpromoted.plannedDelta,
            `promoted delta ${promoted.plannedDelta} must exceed unpromoted ${unpromoted.plannedDelta}`,
        )
    })
})

// ===========================================================================
// C-3 / C-4 — the veto and the current-turn floor
// ===========================================================================

describe("CP-037 C-3/C-4 — the promotion-aware veto and the current-turn floor", () => {
    it("T-1: an unpromoted user-authored message is skipped from the removal set", async () => {
        const messages = conversation()
        const state = stateFor(messages)
        const config = makeConfig()

        const run = await runCompress(state, messages, config, "msg0000", "msg0002")

        assert.equal(run.ok, true, run.error)
        const op = stagedCompress(state)
        assert.ok(op, "compress staged")
        assert.equal(op.manageableMessageIds.includes("u_first"), false, "vetoed")
        assert.deepEqual(op.manageableMessageIds, ["a1", "a2"])
    })

    it("T-1: a PROMOTED user-authored message is included", async () => {
        const messages = conversation()
        const state = stateFor(messages)
        const config = makeConfig()

        await handlePromote(cmdCtx(state, config, messages, ["msg0000"]))
        const run = await runCompress(state, messages, config, "msg0000", "msg0002")

        assert.equal(run.ok, true, run.error)
        const op = stagedCompress(state)
        assert.ok(op, "compress staged")
        assert.equal(op.manageableMessageIds.includes("u_first"), true, "promotion lifts the veto")
    })

    it("T-8: allPromoted (reset) reaches user messages with no per-message act", async () => {
        const messages = conversation()
        const state = stateFor(messages)
        const config = makeConfig()
        state.allPromoted = true

        const run = await runCompress(state, messages, config, "msg0000", "msg0002")

        assert.equal(run.ok, true, run.error)
        const op = stagedCompress(state)
        assert.ok(op, "compress staged")
        assert.equal(op.manageableMessageIds.includes("u_first"), true)
        assert.equal(state.promotedCallIds.size, 0, "reach without any promotion act")
    })

    it("T-6b: under allPromoted, a range covering the CURRENT turn is rejected at validation", async () => {
        const messages = conversation()
        const state = stateFor(messages)
        const config = makeConfig()
        state.allPromoted = true

        const run = await runCompress(state, messages, config, "msg0000", "msg0003")

        assert.equal(run.ok, false, "must refuse")
        assert.match(run.error!, /currently executing/)
        assert.equal(state.stagedOps.length, 0, "nothing staged — the whole operation is rejected")
    })

    it("T-6b CONTROL: the identical reset-path range STOPPING SHORT of the current turn is accepted", async () => {
        // Without this the previous test cannot distinguish "the current-turn floor fired" from
        // "compress rejects reset-path ranges" (check #11 — every negative claim needs a
        // positive control through the same instrument).
        const messages = conversation()
        const state = stateFor(messages)
        const config = makeConfig()
        state.allPromoted = true

        const run = await runCompress(state, messages, config, "msg0000", "msg0002")

        assert.equal(run.ok, true, run.error)
        assert.equal(state.stagedOps.length, 1)
    })

    it("the ordinary unpromoted path retains the current turn via the veto, WITHOUT firing the floor", async () => {
        // C-2 refuses to GRANT the current turn, so the only way a range covers it on the
        // ordinary path is by spanning it unpromoted — which the veto would skip. The floor is
        // scoped to what compress actually selects, so a range spanning the current turn while
        // it is still vetoed stages normally with the message retained.
        const messages = conversation()
        const state = stateFor(messages)
        const config = makeConfig()

        const run = await runCompress(state, messages, config, "msg0000", "msg0003")

        assert.equal(run.ok, true, run.error)
        const op = stagedCompress(state)
        assert.ok(op, "compress staged")
        assert.equal(op.manageableMessageIds.includes("u_current"), false, "retained, not removed")
        assert.equal(op.manageableMessageIds.includes("u_first"), false, "retained, not removed")
    })

    it("T-10: under protectedUserMessages:false the veto is off, exactly as today", async () => {
        const messages = conversation()
        const state = stateFor(messages)
        const config = makeConfig({ protectedUserMessages: false })

        const run = await runCompress(state, messages, config, "msg0000", "msg0002")

        assert.equal(run.ok, true, run.error)
        const op = stagedCompress(state)
        assert.ok(op, "compress staged")
        assert.equal(op.manageableMessageIds.includes("u_first"), true, "ordinary content")
    })

    it("T-10: under protectedUserMessages:false the current-turn floor is scoped out too", async () => {
        // The floor belongs to the protection regime the key constitutes: an operator who turns
        // user-message protection off has said to treat these as ordinary content, and T-10
        // requires that configuration to behave as it does today.
        const messages = conversation()
        const state = stateFor(messages)
        const config = makeConfig({ protectedUserMessages: false })

        const run = await runCompress(state, messages, config, "msg0000", "msg0003")

        assert.equal(run.ok, true, run.error)
        const op = stagedCompress(state)
        assert.ok(op, "compress staged")
        assert.equal(op.manageableMessageIds.includes("u_current"), true)
    })
})

// ===========================================================================
// B-1 — APPLY-TIME current-turn revalidation (the T-6 witness)
// ===========================================================================

describe("CP-037 B-1 — a staged compress cannot remove a message that BECAME current", () => {
    /**
     * The witness A-8 wrongly recorded as impossible. It composes two of this wave's own
     * findings and needs no compaction:
     *
     *   1. A capacity-entered phase holds a grant and a staged compress for user message A,
     *      staged while a later genuine user message B was current — so C-4 passed at stage time.
     *   2. OpenCode revert cleanup removes B and the assistant calls after it WITHOUT invoking
     *      compaction, so ICM's compaction clear never runs and both grant and queue survive.
     *   3. The next ordinary prompt is an attachment-only all-synthetic submission — one of
     *      F-4's verified host routes — which `getLastUserMessage` skips.
     *   4. A is therefore current by ICM's own proxy, and the already-staged compression would
     *      remove the instruction being executed.
     *
     * Stage-time validation cannot close this; the property has to be re-evaluated where the
     * removal actually happens.
     */
    const stageThenTransition = async () => {
        const messages = [
            userMsg("u_A", [authoredPart("THE EARLIER INSTRUCTION ".repeat(30))], 100),
            asstMsg("a1", [{ type: "text", text: "FIRST REPLY ".repeat(60) }], 200),
            asstMsg("a2", [{ type: "text", text: "SECOND REPLY ".repeat(60) }], 300),
            userMsg("u_B", [authoredPart("THE LIVE INSTRUCTION ".repeat(30))], 400),
        ]
        const state = stateFor(messages)
        const config = makeConfig()

        // A is promoted and a range ENDING BEFORE B is staged. C-4 passes: B is current.
        await handlePromote(cmdCtx(state, config, messages, ["msg0000"]))
        const run = await runCompress(state, messages, config, "msg0000", "msg0002")
        assert.equal(run.ok, true, run.error)
        const op = stagedCompress(state)
        assert.ok(op, "compress staged")
        assert.equal(op.manageableMessageIds.includes("u_A"), true, "A is in the removal set")

        // Host revert cleanup drops B and everything after it; the next prompt is
        // attachment-only all-synthetic (MCP text resource: synthetic preamble + synthetic
        // content, no file residual). No compaction occurs, so ICM clears nothing.
        const afterCleanup = [
            messages[0],
            messages[1],
            messages[2],
            userMsg(
                "u_mcp",
                [
                    syntheticPart("Called the Read tool with the following input: ..."),
                    syntheticPart("RESOURCE BODY ".repeat(40)),
                ],
                500,
            ),
        ]
        return { state, config, afterCleanup, op }
    }

    it("the transition is REAL: A becomes current, and grant plus queue survive", async () => {
        const { state, afterCleanup } = await stageThenTransition()

        // A-6 REWRITE (CP-040 §4.1). This asserted `getLastUserMessage(...) === "u_A"` under the
        // label "A is current by the proxy". DR-1 widens that selector to admit host-synthetic
        // continuations, so it now correctly returns `u_mcp` — and B-1's witness is UNCHANGED,
        // because the guard was never really about the positional selector. It is about the
        // instruction being executed, and `u_mcp` is attachment-only all-synthetic: it carries
        // no authored part and no instruction.
        //
        // Both selectors are asserted so the DIVERGENCE is the fixture rather than an
        // assumption. The old form could not distinguish "A is the instruction" from "A happens
        // to be positionally last", which is precisely the conflation §4.1 removes.
        assert.equal(
            getLastUserMessage(afterCleanup)?.info.id,
            "u_mcp",
            "the turn boundary is the new prompt — DR-1 admits host-synthetic continuations",
        )
        assert.equal(
            getInstructionBeingExecuted(afterCleanup)?.info.id,
            "u_A",
            "but the INSTRUCTION is A again — the premise A-8 denied, now keyed on authorship",
        )
        assert.equal(state.promotedCallIds.size, 1, "grant survived host cleanup")
        assert.equal(state.stagedOps.length, 1, "queue survived host cleanup")
    })

    it("applying the queue does NOT remove the now-current message", async () => {
        const { state, afterCleanup } = await stageThenTransition()

        applyStagedQueue(state, afterCleanup, noopLogger)
        const omitted = deriveCurrentCompressionSnapshot(state, afterCleanup).view.omittedMessageIds

        assert.equal(
            omitted.has("u_A"),
            false,
            "the instruction now being executed must not be removed by a queue staged earlier",
        )
        // CONTROL: the apply really did run and really does remove messages — so A's absence is
        // the guard firing, not an inert application.
        assert.equal(omitted.has("a1"), true, "the rest of the range applied")
        assert.equal(omitted.has("a2"), true)
    })

    it("CONTROL: with no transition, the same queue DOES remove A", async () => {
        // Proves the guard is keyed on the apply-time current turn rather than suppressing user
        // messages generally: apply against the ORIGINAL snapshot, where B is still current and
        // A is an ordinary promoted message, and A is removed as staged.
        const messages = [
            userMsg("u_A", [authoredPart("THE EARLIER INSTRUCTION ".repeat(30))], 100),
            asstMsg("a1", [{ type: "text", text: "FIRST REPLY ".repeat(60) }], 200),
            asstMsg("a2", [{ type: "text", text: "SECOND REPLY ".repeat(60) }], 300),
            userMsg("u_B", [authoredPart("THE LIVE INSTRUCTION ".repeat(30))], 400),
        ]
        const state = stateFor(messages)
        const config = makeConfig()
        await handlePromote(cmdCtx(state, config, messages, ["msg0000"]))
        await runCompress(state, messages, config, "msg0000", "msg0002")

        applyStagedQueue(state, messages, noopLogger)

        assert.equal(
            deriveCurrentCompressionSnapshot(state, messages).view.omittedMessageIds.has("u_A"),
            true,
            "A is removed when it is not current",
        )
    })

    it("under protectedUserMessages:false the apply-time guard is scoped out too (T-10)", async () => {
        // A-7's scoping holds at apply time as well: with protection off, C-4 never fired at
        // stage time and the operation may legitimately cover the then-current turn, so
        // revalidating here would re-break T-10.
        const messages = [
            userMsg("u_A", [authoredPart("EARLIER ".repeat(30))], 100),
            asstMsg("a1", [{ type: "text", text: "FIRST REPLY ".repeat(60) }], 200),
            asstMsg("a2", [{ type: "text", text: "SECOND REPLY ".repeat(60) }], 300),
            userMsg("u_B", [authoredPart("LIVE ".repeat(30))], 400),
        ]
        const state = stateFor(messages)
        const config = makeConfig({ protectedUserMessages: false })
        await runCompress(state, messages, config, "msg0000", "msg0002")
        const afterCleanup = [
            messages[0],
            messages[1],
            messages[2],
            userMsg("u_mcp", [syntheticPart("RESOURCE ".repeat(40))], 500),
        ]

        applyStagedQueue(state, afterCleanup, noopLogger)

        assert.equal(
            deriveCurrentCompressionSnapshot(state, afterCleanup).view.omittedMessageIds.has("u_A"),
            true,
            "unchanged under `false`",
        )
    })
})

// ===========================================================================
// CP-040 §3.1 — the two new predicates, and what each is NOT
// ===========================================================================

describe("CP-040 §3.1 — isVisibleHostUserMessage and isIcmTurnBoundaryMessage", () => {
    // The former local `drivable()` helper is RETIRED: it added exactly the agent/model pair
    // `userMsg` now supplies by default (CP-040 DR-1 fixture faithfulness), so it had become an
    // identity function. Tests that need the fields ABSENT use `bareUserMsg` and say so.
    const ICM_ID = "msg_icm_summary_0123456789abcdef"

    describe("isVisibleHostUserMessage — does the model PAY for this message?", () => {
        it("ADMITS an all-synthetic host callback — the root repair (§0.2)", () => {
            const callback = userMsg(
                "u_cb",
                [syntheticPart("<task_result>child finished</task_result>")],
                100,
            )
            assert.equal(isVisibleHostUserMessage(callback), true)
            // A-6 REWRITE (CP-040 §3.1). This asserted `isIgnoredUserMessage(callback) === true`
            // with the message "the old predicate still says skip", pinning the CONTRAST between
            // the new predicate and the proxy it was replacing. That contrast was the right thing
            // to pin while the proxy still existed; §3.1 removes it, so the assertion now pins a
            // predicate that no longer exists in that form.
            //
            // Rewritten to the CP's SPECIFIED behaviour rather than to whatever passes: the two
            // predicates must now AGREE on a host callback, because both ask ownership. The
            // disagreement they must still show is on ICM's own message, asserted directly below
            // so the agreement above cannot be satisfied by a predicate that says "false" to
            // everything.
            assert.equal(isIgnoredUserMessage(callback), false, "and so does the redefined one")
            const own = userMsg(ICM_ID, [syntheticPart("[icm] U2 notice")], 100)
            assert.equal(isIgnoredUserMessage(own), true, "CONTROL: ICM's own is still skipped")
            assert.equal(isVisibleHostUserMessage(own), false, "and both agree it is not host")
        })

        it("EXCLUDES ICM's own message by IDENTITY, not by the synthetic proxy", () => {
            const own = userMsg(ICM_ID, [syntheticPart("[icm] U2 notice")], 100)
            assert.equal(isVisibleHostUserMessage(own), false)
            assert.equal(isIcmGeneratedMessage(own), true, "and it is excluded for THAT reason")
        })

        it("excludes all-ignored, empty, and non-user; admits authored and mixed", () => {
            assert.equal(isVisibleHostUserMessage(userMsg("u_i", [ignoredPart()], 100)), false)
            assert.equal(isVisibleHostUserMessage(userMsg("u_e", [], 100)), false)
            assert.equal(
                isVisibleHostUserMessage(asstMsg("a1", [{ type: "text", text: "hi" }], 100)),
                false,
            )
            assert.equal(isVisibleHostUserMessage(userMsg("u_a", [authoredPart()], 100)), true)
            // Mixed ignored/synthetic: a part is unignored, so the model still pays for it.
            const mixed = userMsg("u_m", [ignoredPart(), syntheticPart("x")], 100)
            assert.equal(isVisibleHostUserMessage(mixed), true)
            // ...but it holds no live authored part, so it is NOT the protected class.
            assert.equal(isUserAuthoredMessage(mixed), false, "visible is not authored")
        })
    })

    describe("isIcmTurnBoundaryMessage — is this a host prompt ICM may call the current turn?", () => {
        it("admits a host callback carrying agent+model (DD-2)", () => {
            const cb = userMsg("u_cb", [syntheticPart("<task_result>done</task_result>")], 100)
            assert.equal(isIcmTurnBoundaryMessage(cb), true)
        })

        it("LOAD-BEARING NEGATIVE: ICM's own message carries agent+model and is still refused", () => {
            // `createSyntheticUserMessage` COPIES agent/model from its base, so this record
            // satisfies the field test on its own. Only the visibility conjunct refuses it — drop
            // that conjunct and this test is the one that fails.
            const own = userMsg(ICM_ID, [syntheticPart("[icm] U2 notice")], 100)
            assert.equal(own.info.agent, "build", "fixture guard: the field test WOULD pass")
            assert.ok(own.info.model, "fixture guard: model present")
            assert.equal(isIcmTurnBoundaryMessage(own), false, "refused on ownership")
        })

        it("refuses a visible host message that carries no prompt-driving fields", () => {
            // Bare visible content is not a prompt record. Verified against OpenCode d8c23abcb:
            // all TEN sites that persist a SessionV1.User carry agent and model, measured at
            // 28,891/28,891 persisted user messages (CP-040 DD-7 Revision 14).
            const bare = bareUserMsg("u_bare", [authoredPart()], 100)
            assert.equal(isVisibleHostUserMessage(bare), true, "fixture guard: it IS visible")
            assert.equal(isIcmTurnBoundaryMessage(bare), false, "but not a turn boundary")
        })

        it("refuses a partial model record — providerID/modelID must both be present", () => {
            const partial = bareUserMsg("u_p", [authoredPart()], 100)
            partial.info.agent = "build"
            partial.info.model = { providerID: "anthropic" }
            assert.equal(isIcmTurnBoundaryMessage(partial), false)
            // POSITIVE CONTROL: completing the record flips it, so the refusal above is the
            // field check rather than something else in the conjunction.
            partial.info.model.modelID = "claude-opus-5"
            assert.equal(isIcmTurnBoundaryMessage(partial), true)
        })

        it("does not test tools/system/format — that would exclude host continuations", () => {
            // The subtle half of the source verification: tools/system/format appear only on the
            // ordinary-prompt record (prompt.ts:1218). A compaction summary (:938), the tool
            // wrapper (:997) and the plan-exit acceptance (plan.ts:53) carry agent+model only.
            const continuation = userMsg(
                "u_cont",
                [syntheticPart("Summarize the task tool output above")],
                100,
            )
            assert.equal((continuation.info as any).tools, undefined, "fixture guard: no tools")
            assert.equal(isIcmTurnBoundaryMessage(continuation), true, "still a turn boundary")
        })

        describe("EXCLUDES a complete branch-closure record — the DD-7 defect repair", () => {
            /**
             * A complete closure pair as the host writes one. The metadata key and the closure
             * sentence are spelled as LITERALS rather than imported from
             * `lib/messages/closure-record.ts`: this fixture has to be able to disagree with ICM's
             * copy, which is the only way it can catch the copy drifting from the host.
             */
            const closureRecord = (id = "u_closure"): any => ({
                info: { id, sessionID: SES, role: "user", time: { created: 300 }, ...PROMPT_FIELDS },
                parts: [
                    {
                        id: `prt_${id}`,
                        sessionID: SES,
                        messageID: id,
                        type: "text",
                        synthetic: true,
                        text: "[Branch closure] This Session's prior Task execution: The tracked execution completed before cancellation took effect.",
                        metadata: {
                            "acf.branch_closure": {
                                version: 1,
                                freeze_owner_operation_id: "op_freeze_1",
                                generation: 1,
                                fact_key: "fk_1",
                                identity_source: "session_identity",
                                record_kind: "self",
                                subject_session_id: SES,
                                terminal_outcome: "completed",
                            },
                        },
                    },
                ],
            })

            it("is visible and carries all four fields — and is still NOT the current turn", () => {
                const rec = closureRecord()
                assert.equal(
                    isVisibleHostUserMessage(rec),
                    true,
                    "the model PAYS for it, so it must stay visible",
                )
                assert.equal(rec.info.agent, "build", "fixture guard: the field test WOULD pass")
                assert.ok(
                    rec.info.model?.providerID && rec.info.model?.modelID,
                    "fixture guard: the model record is complete",
                )
                assert.equal(isIcmTurnBoundaryMessage(rec), false, "but it is not an operational turn")

                // POSITIVE CONTROL: drop ONLY the closure metadata, and the same message — still
                // all-synthetic, still visible, same fields — becomes a turn boundary again. The
                // refusal above is therefore the closure gate, not the field test and not
                // visibility.
                const continuation = closureRecord("u_cont2")
                delete continuation.parts[0].metadata
                assert.equal(isIcmTurnBoundaryMessage(continuation), true)
            })

            it("getLastUserMessage skips it and selects the real prior turn", () => {
                // Asserted AT THE CONSUMER, not only at the predicate. Every consequence of the
                // defect — accumulation attribution, Tier-3 sunset timing, session/agent/model and
                // tokenizer backfill — arrives through this selector, and a predicate-only
                // assertion would not have shown the rendering of it.
                const live = [
                    userMsg("u_real", [authoredPart()], 100),
                    asstMsg("a1", [{ type: "text", text: "working" }], 200),
                    closureRecord("u_closure"),
                ]
                assert.equal(getLastUserMessage(live)?.info.id, "u_real")
            })

            it("a MALFORMED lookalike IS still a turn boundary — the dormancy direction", () => {
                // The asymmetry the strict gate exists for. The host calls a partial or malformed
                // lookalike "ordinary synthetic transcript data", and ordinary host-synthetic
                // content is exactly what DR-1 widened this predicate to admit. Over-excluding
                // here is the dormancy bug (§0.3) returning by a new route, so this test fails if
                // ICM's replication is ever loosened to a key-only check.
                const malformed = closureRecord("u_bad")
                malformed.parts[0].metadata["acf.branch_closure"].version = 2
                assert.equal(isIcmTurnBoundaryMessage(malformed), true)
            })

            it("isUserAuthoredMessage already refused it, so the guard selector needed no change", () => {
                // CONFIRMED here rather than assumed. A complete pair's only part is synthetic and
                // this predicate requires a part that is neither ignored NOR synthetic, so
                // `getInstructionBeingExecuted` was never exposed to the defect — which is why
                // this lane changes nothing on the CP-037 current-turn guards.
                const rec = closureRecord()
                assert.equal(isUserAuthoredMessage(rec), false)
                const live = [userMsg("u_real", [authoredPart()], 100), rec]
                assert.equal(
                    getInstructionBeingExecuted(live)?.info.id,
                    "u_real",
                    "the authored instruction, not the closure record",
                )
            })
        })
    })
})

// ===========================================================================
// CP-040 §4.1 — the guard-scoped authored selector, and the containment
//               invariant that succeeds CP-037's A-10
// ===========================================================================

describe("CP-040 §4.1 — getInstructionBeingExecuted and the containment invariant", () => {
    const ICM_ID = "msg_icm_summary_0123456789abcdef"
    const bothFlags = (text = "BOTH FLAGS"): any => ({
        type: "text",
        text,
        ignored: true,
        synthetic: true,
    })

    describe("the containment invariant — isUserAuthoredMessage ⟹ isVisibleHostUserMessage", () => {
        /**
         * A-10's SUCCESSOR, and the reason the relation changed shape.
         *
         * CP-037 recorded an invariant that `getLastUserMessage` and `resolveRange` were "keyed
         * identically", and warned that changing one alone would silently reopen a fail-open
         * "with no test naming the relationship". That identity is ALREADY BROKEN at this tree:
         * lane 4a routed `resolveRange`'s three sites to `!isVisibleHostUserMessage` while the
         * shared selector stayed on `isIgnoredUserMessage`. Identity was the MECHANISM, not the
         * goal.
         *
         * The goal is that a guard refusal be ACTIONABLE: the message a guard names as the
         * instruction must be one `resolveRange` admits, so "end the range before that message"
         * addresses a message the agent can actually name. That is CONTAINMENT, one direction
         * only — and it is now a relationship someone can violate knowingly rather than by
         * accident.
         */
        it("holds exhaustively over every part-flag combination, ID class and role", () => {
            const alphabet: Array<[string, () => any]> = [
                ["authored", () => authoredPart("A")],
                ["syntheticOnly", () => syntheticPart("S")],
                ["ignoredOnly", () => ignoredPart("I")],
                ["bothFlags", () => bothFlags()],
            ]
            let authoredSeen = 0
            let visibleNotAuthoredSeen = 0
            let checked = 0

            // Every subset of the 4-element part alphabet (16) x host/ICM id x user/assistant.
            for (let mask = 0; mask < 16; mask++) {
                const parts = alphabet.filter((_, bit) => mask & (1 << bit)).map(([, make]) => make())
                for (const id of ["u_host", ICM_ID]) {
                    for (const role of ["user", "assistant"]) {
                        const msg: any =
                            role === "user" ? userMsg(id, parts, 100) : asstMsg(id, parts, 100)
                        const authored = isUserAuthoredMessage(msg)
                        const visible = isVisibleHostUserMessage(msg)
                        checked++
                        if (authored) {
                            authoredSeen++
                            assert.equal(
                                visible,
                                true,
                                `containment violated: mask=${mask} id=${id} role=${role}`,
                            )
                        } else if (visible) {
                            visibleNotAuthoredSeen++
                        }
                    }
                }
            }

            // The sweep must not be vacuous in EITHER direction, or it would pass against a
            // predicate that always returns false and against one that returns true for
            // everything. Both witnesses are asserted, not assumed.
            assert.equal(checked, 64, "the sweep really enumerated the whole matrix")
            assert.ok(authoredSeen > 0, "the antecedent is satisfiable — containment is not vacuous")
            assert.ok(
                visibleNotAuthoredSeen > 0,
                "containment is PROPER, not equality — visible-but-unauthored exists",
            )
        })

        it("the selector's own output is compress-reachable — the invariant in operational form", () => {
            const live = [
                userMsg("u_A", [authoredPart("THE INSTRUCTION")], 100),
                asstMsg("a1", [{ type: "text", text: "reply" }], 200),
                userMsg("u_cb", [syntheticPart("<task_result>done</task_result>")], 300),
            ]
            const selected = getInstructionBeingExecuted(live)
            assert.equal(selected?.info.id, "u_A")
            assert.equal(
                isVisibleHostUserMessage(selected as any),
                true,
                "a message a guard can refuse over is a message resolveRange admits",
            )
        })
    })

    describe("the selector — authorship, not position", () => {
        it("skips a host-synthetic callback sitting LAST and selects the authored instruction", () => {
            const live = [
                userMsg("u_A", [authoredPart("THE INSTRUCTION")], 100),
                asstMsg("a1", [{ type: "text", text: "reply" }], 200),
                userMsg("u_cb", [syntheticPart("<task_result>done</task_result>")], 300),
            ]
            // FIXTURE GUARD by ID, not by flag: the callback is HOST-shaped, so it is skipped
            // for holding no authored part rather than for being ICM's own.
            assert.equal(isIcmGeneratedMessage(live[2]), false, "host-shaped id")
            assert.equal(isVisibleHostUserMessage(live[2]), true, "and the model pays for it")
            assert.equal(getInstructionBeingExecuted(live)?.info.id, "u_A")
        })

        it("selects the LATEST authored message when several are present", () => {
            const live = [
                userMsg("u_A", [authoredPart("FIRST")], 100),
                userMsg("u_B", [authoredPart("SECOND")], 200),
            ]
            assert.equal(getInstructionBeingExecuted(live)?.info.id, "u_B")
        })

        it("skips ICM's own message even when it carries a clean part", () => {
            // The ownership half is not inherited from the flags: a summary carrier's body text
            // is neither ignored nor synthetic in the general case.
            const own = userMsg(ICM_ID, [authoredPart("[Compressed conversation block]")], 300)
            const live = [userMsg("u_A", [authoredPart("THE INSTRUCTION")], 100), own]
            assert.equal(isIcmGeneratedMessage(own), true, "fixture guard: ICM-owned by ID")
            assert.equal(getInstructionBeingExecuted(live)?.info.id, "u_A")
        })

        it("returns null when no authored instruction is present — the guards stand down", () => {
            const live = [
                userMsg("u_cb", [syntheticPart("<task_result>done</task_result>")], 100),
                asstMsg("a1", [{ type: "text", text: "reply" }], 200),
            ]
            assert.equal(getInstructionBeingExecuted(live), null)
            assert.equal(getInstructionBeingExecuted([]), null)
        })

        it("DIVERGENCE FROM getLastUserMessage is the point, and is asserted directly", () => {
            const mixed = userMsg("u_mixed", [ignoredPart(), syntheticPart("directive")], 300)
            const live = [userMsg("u_A", [authoredPart("THE INSTRUCTION")], 100), mixed]
            assert.equal(
                getLastUserMessage(live)?.info.id,
                "u_mixed",
                "the turn selector takes the positionally-last visible host message",
            )
            assert.equal(
                getInstructionBeingExecuted(live)?.info.id,
                "u_A",
                "the guard selector takes the last AUTHORED one — different question, different answer",
            )
        })
    })
})

// ===========================================================================
// CP-040 §4.1 — the apply-time guard is scoped to the class the regime governs
// ===========================================================================

describe("CP-040 §4.1 — the apply-time guard RE-SELECTS the instruction being executed", () => {
    /**
     * THE ASYMMETRY. C-3's stage-time veto asks `protectedUserMessages && isUserAuthoredMessage(msg)
     * && !promoted` (`compress.ts`). B-1's apply-time exclusion asked only "is this the message
     * `getLastUserMessage` returns". Those are different questions about one regime, and the gap
     * is reachable TODAY — narrowly, which is why it survived.
     *
     * `isUserAuthoredMessage` is NARROWER than `!isIgnoredUserMessage`, not its negation (see its
     * docblock). A message mixing an ignored-non-synthetic part with a synthetic-non-ignored part
     * is "not ignored", so `getLastUserMessage` selects it, while holding no live authored part.
     *
     * REWRITTEN FOR THE SELECTOR (CP-040 §4.1, A-6 precedent). An earlier form of this block
     * asserted the behaviour of a CONJUNCT — `!isUserAuthoredMessage(live)` applied to a message
     * `getLastUserMessage` had already chosen. The user ruling of 2026-08-26 replaced that shape
     * with a guard-scoped selector, and the two are not variants of one fix:
     *
     *   - A conjunct can only DECLINE TO EXCLUDE. It closes the over-protection direction and
     *     leaves the fail-open one open, because when the positional selector walks past the
     *     instruction the conjunct is being asked about the wrong message entirely.
     *   - Re-selection asks one question — "where is the instruction?" — and closes both.
     *
     * THE DISCRIMINATION, run rather than argued. Removing the conjunct changed NOTHING in this
     * suite (1833 / 1832 pass, unchanged); deleting the exclusion entirely turns 12 tests red,
     * including B-1's own and the B-1F blocks below. That is exactly the calibrated control this
     * block already specified for itself, and both halves were executed. The conjunct was
     * subsumed, not weakened: every message the selector returns satisfies `isUserAuthoredMessage`
     * by construction, so the conjunct had become an assertion about the selector, restated at its
     * consumer. The third test below pins what the conjunct could NOT do, and it is red without
     * the selector.
     *
     * STILL TRUE, and the reason the selector had to exist: DR-1 widens `getLastUserMessage` to
     * the latest visible HOST user message, admitting all-synthetic async callbacks and host
     * continuations. Today all-synthetic messages are skipped, so "last user message" and
     * "instruction being executed" coincide; DR-1 removes that coincidence. A promoted callback
     * that is the live turn — the state right after delivery, which DD-2 makes intentional —
     * must not be stripped from its own compress while the tool reports success.
     *
     * WHAT THIS BLOCK IS MEASURED TO CATCH, stated no wider than it exercises. The change lives in
     * `deriveEffectiveOps`, which B-1F established is the ONE seam feeding both the flat candidate
     * and the authoritative record. So these tests enter at `prepareStagedQueue` and assert the
     * DERIVATION. They do not re-prove propagation to the bound record or the rendered request —
     * the B-1F blocks below own that, and they remain this block's calibrated negative control:
     * deleting the exclusion entirely must turn them red.
     */
    /**
     * Not ignored (a part is unignored) and not all-synthetic (a part is unsynthetic), so
     * `getLastUserMessage` selects it — yet no part is BOTH unignored and unsynthetic, so it holds
     * no live authored content and `isUserAuthoredMessage` is false.
     */
    const mixedMsg = (created = 100): any =>
        userMsg("u_mixed", [ignoredPart(), syntheticPart("MACHINE CONTINUATION ".repeat(20))], created)

    const deriveOver = (state: any, live: any[]): any =>
        prepareStagedQueue(
            state,
            live,
            noopLogger,
            measureMessageTokensFor(state, new Set<string>()),
        )

    it("FIXTURE GUARD: the mixed message is current by ICM's proxy yet is not user-authored", () => {
        const live = [mixedMsg(), asstMsg("a1", [{ type: "text", text: "REPLY ".repeat(60) }], 200)]
        assert.equal(getLastUserMessage(live)?.info.id, "u_mixed", "selected as the current turn")
        assert.equal(
            isUserAuthoredMessage(live[0]),
            false,
            "but it holds no part that is neither ignored nor synthetic",
        )
        // ...so the guard selector walks past it, and with nothing authored behind it there is
        // no instruction to protect. That is the null case, and it is not a degraded one.
        assert.equal(getInstructionBeingExecuted(live), null, "the two selectors disagree here")
    })

    it("a live message the regime does NOT govern stays in the effective removal set", async () => {
        const messages = [
            mixedMsg(100),
            asstMsg("a1", [{ type: "text", text: "FIRST REPLY ".repeat(60) }], 200),
            asstMsg("a2", [{ type: "text", text: "SECOND REPLY ".repeat(60) }], 300),
            userMsg("u_B", [authoredPart("THE LIVE INSTRUCTION ".repeat(30))], 400),
        ]
        const state = stateFor(messages)
        const config = makeConfig()

        // No promotion needed: the stage-time veto does not fire on a message that is not
        // user-authored, so it stages as ordinary manageable content.
        const run = await runCompress(state, messages, config, "msg0000", "msg0002")
        assert.equal(run.ok, true, run.error)
        const op = stagedCompress(state)
        assert.ok(op, "compress staged")
        assert.equal(op.guardCurrentTurn, true, "FIXTURE GUARD: the guard regime is in force")
        assert.equal(op.manageableMessageIds.includes("u_mixed"), true, "staged for removal")

        // Revert cleanup drops u_B, so the mixed message becomes current by ICM's proxy.
        const live = [messages[0], messages[1], messages[2]]
        assert.equal(getLastUserMessage(live)?.info.id, "u_mixed", "FIXTURE GUARD: now current")

        const prepared = deriveOver(state, live)
        const effective = prepared.effectiveOps.find((o: any) => o.tool === "compress")
        assert.ok(effective, "the operation survives derivation")
        assert.equal(
            effective.manageableMessageIds.includes("u_mixed"),
            true,
            "a message `protectedUserMessages` does not govern must not be withheld from its own compress",
        )
        // POSITIVE CONTROL: derivation really ran over a real operation, so the assertion above
        // is the conjunct holding rather than an unbuilt or empty effective set.
        assert.equal(effective.manageableMessageIds.includes("a1"), true, "the range is intact")
        assert.equal(effective.manageableMessageIds.includes("a2"), true)
    })

    it("CONTROL: an AUTHORED live message is still withheld — B-1 is preserved, not weakened", async () => {
        const messages = [
            userMsg("u_A", [authoredPart("THE EARLIER INSTRUCTION ".repeat(30))], 100),
            asstMsg("a1", [{ type: "text", text: "FIRST REPLY ".repeat(60) }], 200),
            asstMsg("a2", [{ type: "text", text: "SECOND REPLY ".repeat(60) }], 300),
            userMsg("u_B", [authoredPart("THE LIVE INSTRUCTION ".repeat(30))], 400),
        ]
        const state = stateFor(messages)
        const config = makeConfig()
        // Promotion is required here precisely BECAUSE the stage-time veto does govern this one.
        await handlePromote(cmdCtx(state, config, messages, ["msg0000"]))
        const run = await runCompress(state, messages, config, "msg0000", "msg0002")
        assert.equal(run.ok, true, run.error)
        assert.equal(stagedCompress(state).manageableMessageIds.includes("u_A"), true, "staged")

        const live = [messages[0], messages[1], messages[2]]
        assert.equal(getLastUserMessage(live)?.info.id, "u_A", "FIXTURE GUARD: A is current")

        const prepared = deriveOver(state, live)
        const effective = prepared.effectiveOps.find((o: any) => o.tool === "compress")
        assert.ok(effective, "the operation survives derivation")
        assert.equal(
            effective.manageableMessageIds.includes("u_A"),
            false,
            "the instruction being executed is still withheld — a PROMOTED message becoming current is exactly what B-1 exists for",
        )
        assert.equal(effective.manageableMessageIds.includes("a1"), true, "the rest still applies")
    })

    it("THE FAIL-OPEN, closed: the instruction is withheld even when a non-authored message sits LAST", async () => {
        /**
         * WHAT THE CONJUNCT COULD NOT DO, and therefore the reason the fix is a selector.
         *
         * Here the positional selector and the guard selector disagree AND an authored message
         * is behind the disagreement — the case neither the old bare exclusion nor the interim
         * conjunct handled. Positionally last is `u_mixed`, which holds no instruction; the
         * instruction is `u_A`, staged for removal while a later turn made it safe.
         *
         * RED WITHOUT THE SELECTOR. Under the conjunct shape `getLastUserMessage` returns
         * `u_mixed`, `!isUserAuthoredMessage(u_mixed)` is true, and the operation is admitted
         * UNCHANGED — so `u_A`, the instruction being executed, is compressed away while the
         * tool reports success. Verified by running this test against that shape.
         *
         * This is the same class as the async task return CP-040 delivers, reachable today with
         * a mixed-flag message instead of a callback, and it needs no predicate redefinition to
         * exercise.
         */
        const messages = [
            userMsg("u_A", [authoredPart("THE EARLIER INSTRUCTION ".repeat(30))], 100),
            asstMsg("a1", [{ type: "text", text: "FIRST REPLY ".repeat(60) }], 200),
            asstMsg("a2", [{ type: "text", text: "SECOND REPLY ".repeat(60) }], 300),
            userMsg("u_B", [authoredPart("THE LIVE INSTRUCTION ".repeat(30))], 400),
        ]
        const state = stateFor(messages)
        const config = makeConfig()
        await handlePromote(cmdCtx(state, config, messages, ["msg0000"]))
        // Stage-time: u_B is the instruction, so a range over u_A..a2 is legitimately allowed.
        const run = await runCompress(state, messages, config, "msg0000", "msg0002")
        assert.equal(run.ok, true, run.error)
        assert.equal(stagedCompress(state).manageableMessageIds.includes("u_A"), true, "staged")

        // Revert cleanup drops u_B; a mixed-flag host message arrives and sits LAST.
        const live = [messages[0], messages[1], messages[2], mixedMsg(500)]
        assert.equal(
            getLastUserMessage(live)?.info.id,
            "u_mixed",
            "FIXTURE GUARD: positionally last is the message holding no instruction",
        )
        assert.equal(
            getInstructionBeingExecuted(live)?.info.id,
            "u_A",
            "FIXTURE GUARD: the instruction is behind it — this is the disagreement under test",
        )

        const prepared = deriveOver(state, live)
        const effective = prepared.effectiveOps.find((o: any) => o.tool === "compress")
        assert.ok(effective, "the operation survives derivation")
        assert.equal(
            effective.manageableMessageIds.includes("u_A"),
            false,
            "the instruction being executed is withheld even though it is not positionally last",
        )
        // POSITIVE CONTROL: the rest of the range still applies, so the withholding above is the
        // guard firing on one message rather than the whole operation collapsing.
        assert.equal(effective.manageableMessageIds.includes("a1"), true, "the range is intact")
        assert.equal(effective.manageableMessageIds.includes("a2"), true)
    })
})

// ===========================================================================
// §4.1 — the DELIVERED TASK CALLBACK, at all three guards, in both directions
// ===========================================================================

describe("CP-040 §4.1 — a delivered task callback sitting LAST, at all three guards", () => {
    /**
     * THE CASE CP-040 EXISTS FOR, assembled once and asked of every guard.
     *
     * The blocks above establish the pieces separately: §3.1 that the callback class is admitted,
     * §4.1 that the apply-time guard re-selects, B-1 that an earlier instruction survives a host
     * continuation. None of them puts a callback in the position CP-040 actually creates — last,
     * after a real instruction — and then asks BOTH questions of the SAME fixture at all three
     * guards. Separately-true pieces are how a fail-open survives a green suite: each guard can
     * be right about its own half while the pair is wrong.
     *
     * BOTH DIRECTIONS, because a guard has two ways to be wrong and they need opposite fixes:
     *
     *   - FAIL-OPEN — the callback displaces the instruction, the guards go inert, and the real
     *     instruction becomes promotable and compressible. This is what a POSITIONAL selector
     *     does the moment CP-040 delivers a return into the last user-role slot.
     *   - OVER-PROTECTION — the guards treat the callback itself as the instruction, and CP-040's
     *     whole capability is unreachable for the common case. This is what the rejected conjunct
     *     shape did.
     *
     * A test asserting only one direction passes under the other defect. The user ruling of
     * 2026-08-26 is exactly this pairing: a task return is "important, which is why [it is]
     * protected and require[s] promotion, but [it is] not user direction/instruction" — protected
     * by the protected-tool-output regime, NOT by the current-turn guard.
     *
     * KEYED BY ID THROUGHOUT. Every assertion below names `info.id`, never the `synthetic` flag.
     * The flag is the proxy §3.1 removed; a suite that re-checked it would be asserting the
     * mechanism the CP retired rather than the behaviour it bought.
     */

    /** An async task return as the host delivers it: a user-role message, all parts synthetic. */
    const taskCallback = (id: string, created: number): any =>
        userMsg(
            id,
            [syntheticPart(`<task_result>${"SUBAGENT RETURN ".repeat(20)}</task_result>`)],
            created,
        )

    /**
     * msg0000 u_earlier · msg0001 a1 · msg0002 a2 · msg0003 u_instruction · msg0004 a3 ·
     * msg0005 u_callback
     *
     * Two authored messages, deliberately: with only one, "the instruction" and "any authored
     * message" are the same message, and C-2 could not distinguish a guard that refuses the
     * instruction from one that refuses user messages generally.
     */
    function callbackLast(): any[] {
        return [
            userMsg("u_earlier", [authoredPart("AN EARLIER INSTRUCTION ".repeat(30))], 100),
            asstMsg("a1", [{ type: "text", text: "FIRST REPLY ".repeat(60) }], 200),
            asstMsg("a2", [{ type: "text", text: "SECOND REPLY ".repeat(60) }], 300),
            userMsg("u_instruction", [authoredPart("THE LIVE INSTRUCTION ".repeat(30))], 400),
            asstMsg("a3", [{ type: "text", text: "SPAWNING THE TASK ".repeat(60) }], 500),
            taskCallback("u_callback", 600),
        ]
    }

    it("FIXTURE GUARD: the callback is the turn boundary, and the instruction is behind it", () => {
        const messages = callbackLast()

        // The DISAGREEMENT is the fixture. Without it every assertion below could pass because
        // the two selectors happen to agree, which is the pre-CP-040 world.
        assert.equal(
            getLastUserMessage(messages)?.info.id,
            "u_callback",
            "the callback IS the turn boundary — DR-1 admits it, and that is intended",
        )
        assert.equal(
            getInstructionBeingExecuted(messages)?.info.id,
            "u_instruction",
            "but the instruction is the authored message behind it",
        )
        assert.equal(
            isVisibleHostUserMessage(messages[5]),
            true,
            "visible: the model pays for it, so ICM must be able to manage it",
        )
        assert.equal(
            isUserAuthoredMessage(messages[5]),
            false,
            "not authored: there is no instruction in it to protect",
        )
    })

    it("C-2: refuses the instruction, and does not mistake the callback for it", async () => {
        const messages = callbackLast()
        const state = stateFor(messages)
        const config = makeConfig()

        // DIRECTION B — protection. Under a positional selector the callback would be "current",
        // u_instruction would not match, and this promotion would SUCCEED: the fail-open.
        const onInstruction = await handlePromote(cmdCtx(state, config, messages, ["msg0003"]))
        assert.equal(onInstruction.success, false)
        assert.match(onInstruction.message, /currently executing/)
        assert.equal(state.promotedCallIds.has(messageGrantKey("u_instruction")), false)

        // DIRECTION A — capability, twice over.
        // (i) The guard has not over-reached to authored messages in general.
        const onEarlier = await handlePromote(cmdCtx(state, config, messages, ["msg0000"]))
        assert.equal(onEarlier.success, true, onEarlier.message)
        assert.equal(state.promotedCallIds.has(messageGrantKey("u_earlier")), true)

        // (ii) The callback is not refused AS the instruction. Whatever else promote says about
        // a message carrying no promotable part, it must not be this guard's refusal — the
        // callback's protection is the task-return regime, which promotion LIFTS rather than
        // enforces.
        const onCallback = await handlePromote(cmdCtx(state, config, messages, ["msg0005"]))
        assert.doesNotMatch(
            onCallback.message,
            /currently executing/,
            "the callback must not be adjudicated by the current-turn guard",
        )
    })

    it("C-4 ordinary path: the instruction is retained while the callback is admitted", async () => {
        const messages = callbackLast()
        const state = stateFor(messages)
        const config = makeConfig()

        // ONE range spanning both, so the two directions are properties of a single operation
        // rather than of two differently-shaped ones.
        const run = await runCompress(state, messages, config, "msg0000", "msg0005")
        assert.equal(run.ok, true, run.error)

        const op = stagedCompress(state)
        assert.ok(op, "compress staged")

        // DIRECTION B — the instruction is not in the removal set. On this path that is C-3's
        // VETO, not C-4's floor: the floor tests `manageableMessageIds.includes(instruction)`,
        // and the veto has already removed an unpromoted authored message before it looks. The
        // floor is therefore reachable only under `allPromoted` — asserted in the next test, and
        // matching the existing "retains the current turn via the veto, WITHOUT firing the
        // floor" case. Stated because a reader who assumed the floor fired here would draw the
        // wrong conclusion about which guard is load-bearing on the ordinary path.
        assert.equal(
            op.manageableMessageIds.includes("u_instruction"),
            false,
            "the instruction being executed is retained even though a callback sits after it",
        )
        // DIRECTION A — the callback is not retained with it. This is the half that fails if the
        // callback is treated as user-authored content, and CP-040's whole capability with it.
        assert.equal(
            op.manageableMessageIds.includes("u_callback"),
            true,
            "CP-040's capability: a delivered task callback is ordinary manageable host content",
        )
        assert.equal(op.guardCurrentTurn, true, "FIXTURE GUARD: the guard regime is in force")
    })

    it("allPromoted (reset): the floor refuses and NAMES the instruction, not the callback", async () => {
        const messages = callbackLast()
        const config = makeConfig()

        // The reset path lifts the protected-user CLASS with no per-message act, so C-3's veto
        // stands down and C-4's floor becomes the guard that is actually load-bearing. That
        // makes this the ONE path where the floor is reachable, and therefore the one that
        // discriminates the selector — in BOTH directions:
        //
        //   - A positional selector would resolve the instruction to `u_callback`, which is in
        //     range and no longer vetoed, so it would still refuse — but name msg0005. The ref
        //     assertion below is what separates "refused" from "refused for the right message".
        //   - It would then refuse the msg0004-msg0005 range too, because the callback is the
        //     only user message in it. The second half asserts that range STAGES, which is the
        //     over-protection direction.
        const refusing = stateFor(messages)
        refusing.allPromoted = true
        const covered = await runCompress(refusing, messages, config, "msg0000", "msg0005")
        assert.equal(covered.ok, false, "allPromoted does not lift the current-turn floor")
        assert.match(covered.error ?? "", /currently executing/)
        assert.match(
            covered.error ?? "",
            /msg0003/,
            "and it names the INSTRUCTION as the boundary to end before, not the callback",
        )

        const admitting = stateFor(messages)
        admitting.allPromoted = true
        const after = await runCompress(admitting, messages, config, "msg0004", "msg0005")
        assert.equal(after.ok, true, after.error)
        assert.equal(
            stagedCompress(admitting)?.manageableMessageIds.includes("u_callback"),
            true,
            "and the callback remains reachable on the reset path",
        )
    })

    it("B-1: on ONE operation, the instruction is withheld and the callback SURVIVES", async () => {
        // The apply-time pairing, which no existing block reaches: the earlier B-1 tests never
        // put a callback INSIDE the staged range, so they assert the protection half only.
        //
        // Stage-time order puts the callback mid-range and a later authored message current, so
        // C-4 admits the range. Host revert cleanup then drops the instruction, the callback
        // becomes positionally last, and the EARLIER message becomes the instruction — with both
        // it and the callback already in one staged removal set.
        const messages = [
            userMsg("u_earlier", [authoredPart("THE EARLIER INSTRUCTION ".repeat(30))], 100),
            asstMsg("a1", [{ type: "text", text: "FIRST REPLY ".repeat(60) }], 200),
            taskCallback("u_callback", 300),
            userMsg("u_instruction", [authoredPart("THE LIVE INSTRUCTION ".repeat(30))], 400),
        ]
        const state = stateFor(messages)
        const config = makeConfig()

        // Promoted, or C-3's stage-time veto would keep the authored message out of the range
        // and there would be nothing for B-1 to withhold.
        await handlePromote(cmdCtx(state, config, messages, ["msg0000"]))
        const run = await runCompress(state, messages, config, "msg0000", "msg0002")
        assert.equal(run.ok, true, run.error)

        const op = stagedCompress(state)
        assert.ok(op, "compress staged")
        assert.equal(op.manageableMessageIds.includes("u_earlier"), true, "FIXTURE: both staged")
        assert.equal(op.manageableMessageIds.includes("u_callback"), true)

        const live = [messages[0], messages[1], messages[2]]
        assert.equal(
            getLastUserMessage(live)?.info.id,
            "u_callback",
            "FIXTURE GUARD: the callback is now positionally last",
        )
        assert.equal(
            getInstructionBeingExecuted(live)?.info.id,
            "u_earlier",
            "FIXTURE GUARD: and the earlier authored message is now the instruction",
        )

        // `any`, matching the sibling block's `deriveOver`: `effectiveOps` is a discriminated
        // union and `manageableMessageIds` lives only on the compress variant, which `.find()`
        // does not narrow.
        const prepared: any = prepareStagedQueue(
            state,
            live,
            noopLogger,
            measureMessageTokensFor(state, new Set<string>()),
        )
        const effective = prepared.effectiveOps.find((o: any) => o.tool === "compress")
        assert.ok(effective, "the operation survives derivation")

        // DIRECTION B — the instruction is withheld, though it is NOT positionally last.
        assert.equal(
            effective.manageableMessageIds.includes("u_earlier"),
            false,
            "the instruction being executed is withheld from a queue staged before it became one",
        )
        // DIRECTION A — the callback is not withheld with it. This is the half a conjunct-shaped
        // guard gets right and a whole-operation refusal gets wrong.
        assert.equal(
            effective.manageableMessageIds.includes("u_callback"),
            true,
            "the callback stays in its own compress — withholding is per-message, not per-operation",
        )
        assert.equal(effective.manageableMessageIds.includes("a1"), true, "the range is intact")
    })
})

// ===========================================================================
// B-1F — the exclusion must reach the AUTHORITATIVE representation and BOTH
//        accounting currencies, on the PRODUCTION commit paths
// ===========================================================================

describe("CP-037 B-1F — exclusion reaches the journal record, both currencies, and the drop", () => {
    /**
     * WHY THIS SUITE EXISTS, and why the B-1 block above was not sufficient evidence.
     *
     * Those tests call `applyStagedQueue`, whose own source warning says it commits NO journal
     * records and has NO PRODUCTION CALLER. It proves the legacy flat candidate and nothing
     * else. Both real commit paths — explicit execute and overflow preflight — run
     * `prepareStagedQueue → bindPreparedQueue → installStagedQueue`, and bind recompiles the
     * staged operation into an `ExactCompressCommitRecord` whose `omittedMessageIds` replay
     * treats as authority OVER the flat cache. B-1's first implementation filtered only the
     * flat cache, so the excluded message came back through the record on both paths while the
     * four-test witness went on passing.
     *
     * Every test below therefore enters through a production seam and asserts on the
     * representation that seam actually renders from.
     */
    const CMP: any = {
        type: "tool",
        id: "prt_cmp",
        tool: "compress",
        callID: "call_cmp",
        state: { status: "completed", input: {}, output: "" },
    }
    const EXEC: any = {
        type: "tool",
        id: "prt_exec",
        tool: "execute-management",
        callID: "call_exec",
        state: { status: "completed", input: {}, output: "" },
    }
    /** What the explicit path resolves from its own execute-management part (CB-3). */
    const COMMIT: any = {
        kind: "tool-call",
        messageId: "a_exec",
        partId: "prt_exec",
        callId: "call_exec",
    }
    const currency: any = {
        ordinaryCounterId: "provider-usage",
        ordinaryCounterEpoch: TEST_ORDINARY_EPOCH,
        reading: { messageId: "a1", stepFinishPartId: "sf1", timeCreated: 200 },
        overflowCounterId: "overflow-o200k",
        provider: "openai",
        model: "gpt-5.5",
        tokenizer: "o200k",
    }
    const COUNT = (bytes: string): number => Math.ceil(bytes.length / 4)

    // `a_cmp` AUTHORS the compress, so the staged op carries a §2.14 key and the queue can
    // actually compile. Without it `resolveAuthoredKey` returns null, compile fails closed on
    // `missing-authored-key`, bind degrades to null — and every record assertion here would be
    // vacuously true against a record that was never built.
    const stageMessages = (): any[] => [
        userMsg("u_A", [authoredPart("THE EARLIER INSTRUCTION ".repeat(30))], 100),
        asstMsg("a1", [{ type: "text", text: "FIRST REPLY ".repeat(60) }], 200),
        asstMsg("a2", [{ type: "text", text: "SECOND REPLY ".repeat(60) }], 300),
        userMsg("u_B", [authoredPart("THE LIVE INSTRUCTION ".repeat(30))], 400),
        asstMsg("a_cmp", [CMP], 500),
    ]
    // msg0000 u_A · msg0001 a1 · msg0002 a2 · msg0003 u_B · msg0004 a_cmp

    /** Revert cleanup drops `u_B` onward; the next prompt is attachment-only all-synthetic. */
    const afterTransition = (): any[] => [
        userMsg("u_A", [authoredPart("THE EARLIER INSTRUCTION ".repeat(30))], 100),
        asstMsg("a1", [{ type: "text", text: "FIRST REPLY ".repeat(60) }], 200),
        asstMsg("a2", [{ type: "text", text: "SECOND REPLY ".repeat(60) }], 300),
        userMsg(
            "u_mcp",
            [
                syntheticPart("Called the Read tool with the following input: ..."),
                syntheticPart("RESOURCE BODY ".repeat(40)),
            ],
            500,
        ),
        asstMsg("a_exec", [EXEC], 600),
    ]

    const stageThenTransition = async (start = "msg0000", end = "msg0002") => {
        const messages = stageMessages()
        const state = stateFor(messages)
        const config = makeConfig()
        await handlePromote(cmdCtx(state, config, messages, ["msg0000"]))
        const run = await runCompress(state, messages, config, start, end, "a_cmp")
        assert.equal(run.ok, true, run.error)
        const op = stagedCompress(state)
        assert.ok(op, "compress staged")
        assert.ok(
            op.authoredKey,
            "FIXTURE GUARD: the staged op must carry an authored key, or bind degrades and the record assertions prove nothing",
        )
        assert.equal(op.manageableMessageIds.includes("u_A"), true, "A is staged for removal")
        const stagedPlannedDelta = op.plannedDelta
        const live = afterTransition()
        // A-6 REWRITE (CP-040 §4.1) — same substitution as the B-1 block above, same reason.
        // DR-1 makes the attachment-only prompt the turn boundary; the INSTRUCTION is A again,
        // and that is the property every assertion downstream of this guard depends on.
        assert.equal(getLastUserMessage(live)?.info.id, "u_mcp", "the turn boundary moved")
        assert.equal(
            getInstructionBeingExecuted(live)?.info.id,
            "u_A",
            "A is the instruction being executed after the transition",
        )
        return { state, config, op, live, stagedPlannedDelta }
    }

    const bindOn = (
        state: any,
        prepared: any,
        live: any[],
        path: "execute-management" | "overflow-preflight",
    ): any =>
        bindPreparedQueue({
            state,
            messages: live,
            prepared,
            currency,
            commitBoundary: COMMIT,
            countSummaryTokens: COUNT,
            path,
            logger: noopLogger,
        })

    it("EXPLICIT: the bound exact record does not omit the now-current message", async () => {
        const { state, live } = await stageThenTransition()

        const prepared = prepareStagedQueue(
            state,
            live,
            noopLogger,
            measureMessageTokensFor(state, new Set<string>()),
        )
        const bound = bindOn(state, prepared, live, "execute-management")

        assert.notEqual(bound, null, "FIXTURE GUARD: the queue must bind, or this asserts nothing")
        assert.equal(bound.compressRecords.length, 1, "exactly one exact compression record")
        const record = bound.compressRecords[0]
        assert.equal(
            record.omittedMessageIds.includes("u_A"),
            false,
            "the record replay renders from must not omit the instruction being executed",
        )
        assert.equal(record.removableMessageIds.includes("u_A"), false)
        assert.equal(record.selectedSourceMessageIds.includes("u_A"), false)
        // POSITIVE CONTROL: the record is real and DOES omit the rest of the range, so u_A's
        // absence is the exclusion firing rather than an empty or unbuilt record.
        assert.equal(record.omittedMessageIds.includes("a1"), true, "the rest of the range IS omitted")
        assert.equal(record.omittedMessageIds.includes("a2"), true)
    })

    it("EXPLICIT: after install, replay leaves the now-current message in the rendered request", async () => {
        const { state, config, live } = await stageThenTransition()
        const prepared = prepareStagedQueue(
            state,
            live,
            noopLogger,
            measureMessageTokensFor(state, new Set<string>()),
        )
        const bound = bindOn(state, prepared, live, "execute-management")
        assert.notEqual(bound, null, "FIXTURE GUARD: the queue must bind")

        installStagedQueue(state, prepared, bound)

        // End to end, through the same call the transform hook makes.
        const rendered = live.map((m: any) => ({ ...m, parts: [...m.parts] }))
        applyManagement(state, noopLogger, config, rendered)

        assert.ok(
            rendered.some((m: any) => m.info.id === "u_A"),
            "the instruction being executed must survive into the rendered request",
        )
        // POSITIVE CONTROL: the compression really did happen in this same pass.
        assert.equal(
            rendered.some((m: any) => m.info.id === "a1"),
            false,
            "the rest of the range really was compressed away",
        )
    })

    it("PROJECTION: the PERSISTED candidate carries the same corrected record as the live install", async () => {
        const { state, config, live } = await stageThenTransition()
        const prepared = prepareStagedQueue(
            state,
            live,
            noopLogger,
            measureMessageTokensFor(state, new Set<string>()),
        )
        const bound = bindOn(state, prepared, live, "execute-management")
        assert.notEqual(bound, null, "FIXTURE GUARD: the queue must bind")
        const capture = capturePreApplyEvidence(state, 90, "explicit")
        const commitPrepared = prepareDegradedCommitCandidate(state, prepared, bound)

        // This is the object `saveSessionState` writes BEFORE the live mutation, so a defect
        // here is persisted and survives a restart even if live state were somehow correct.
        const projected: any = projectPostInstallState(
            state,
            commitPrepared,
            bound,
            1_000,
            capture,
            config,
            live,
            valueQueueApplication(commitPrepared, bound),
        )

        const exact = snapshotPersistedSessionState(projected).graph.records.filter((r) => r.kind === "exact-compress")
        assert.equal(exact.length, 1, "FIXTURE GUARD: the projection must carry the exact record")
        assert.equal(
            exact[0].omittedMessageIds.includes("u_A"),
            false,
            "the PERSISTED record must not omit the instruction being executed",
        )
        assert.equal(exact[0].omittedMessageIds.includes("a1"), true, "POSITIVE CONTROL: it omits the range")
        assert.equal(
            Object.hasOwn(projected.manage, "messageIds"),
            false,
            "A2 removes the live flat compatibility field",
        )
    })

    it("OVERFLOW: bind, install and same-transform applyManagement keep the now-current message", async () => {
        const { state, config, live } = await stageThenTransition()

        // Mirrors `applyQueueOnOverflowPreflight`: prepare → bind → install, then
        // `applyManagement` LATER IN THE SAME TRANSFORM. This is the path where the defect bit
        // hardest, because the removal happened immediately rather than on a later replay.
        const prepared = prepareStagedQueue(
            state,
            live,
            noopLogger,
            measureMessageTokensFor(state, new Set<string>()),
        )
        const bound = bindOn(state, prepared, live, "overflow-preflight")
        assert.notEqual(bound, null, "FIXTURE GUARD: the overflow queue must bind")
        const applied = installStagedQueue(state, prepared, bound)

        const rendered = live.map((m: any) => ({ ...m, parts: [...m.parts] }))
        applyManagement(state, noopLogger, config, rendered)

        assert.ok(
            rendered.some((m: any) => m.info.id === "u_A"),
            "overflow must not remove the instruction being executed in the same transform",
        )
        assert.equal(applied.opCount, 1, "POSITIVE CONTROL: the queue really did apply")
        assert.equal(
            rendered.some((m: any) => m.info.id === "a1"),
            false,
            "POSITIVE CONTROL: the rest of the range was compressed",
        )
    })

    it("DEGRADE + CURRENCIES: an unbound apply excludes the message AND restates its accounting", async () => {
        const { state, live, stagedPlannedDelta } = await stageThenTransition()
        const measure = measureMessageTokensFor(state, new Set<string>())
        const withheldCost = measure(live[0])
        assert.ok(withheldCost > 0, "FIXTURE GUARD: the withheld message must be worth something")

        const prepared = prepareStagedQueue(state, live, noopLogger, measure)
        // The supported no-bound path (CB-3 could not resolve a boundary): the durable legacy
        // floor receives the surviving targets, so this is exactly where inherited accounting
        // would over-credit unchecked.
        const applied = installStagedQueue(
            state,
            prepareDegradedCommitCandidate(state, prepared, null),
            null,
        )

        assert.equal(Object.hasOwn(state.manage, "messageIds"), false, "no flat field exists")
        assert.equal(
            applied.totalDelta,
            stagedPlannedDelta - withheldCost,
            "the delta must lose exactly the withheld message's measured weight, not inherit the staged figure",
        )
        assert.equal(
            applied.perOpSummaries[0].targetCount,
            2,
            "targetCount is the SURVIVING set (a1, a2), not the staged three",
        )
        assert.ok(
            applied.totalDelta < stagedPlannedDelta,
            "POSITIVE CONTROL: the restatement moved the number in the safe direction",
        )
    })

    it("CONTROL: with no transition the same production path credits the FULL staged delta", async () => {
        // The discriminator for the test above: same fixture, same seam, no transition — so the
        // accounting must be untouched. Without this, a restatement that always fired would pass.
        const messages = stageMessages()
        const state = stateFor(messages)
        const config = makeConfig()
        await handlePromote(cmdCtx(state, config, messages, ["msg0000"]))
        await runCompress(state, messages, config, "msg0000", "msg0002", "a_cmp")
        const staged = stagedCompress(state).plannedDelta

        const prepared = prepareStagedQueue(
            state,
            messages,
            noopLogger,
            measureMessageTokensFor(state, new Set<string>()),
        )
        const applied = installStagedQueue(
            state,
            prepareDegradedCommitCandidate(state, prepared, null),
            null,
        )

        assert.equal(
            deriveCurrentCompressionSnapshot(state, messages).view.omittedMessageIds.has("u_A"),
            true,
            "A is removed when it is not current",
        )
        assert.equal(applied.totalDelta, staged, "and its full planned delta is credited")
        assert.equal(applied.perOpSummaries[0].targetCount, 3, "all three targets survive")
    })

    it("OVERFLOW CURRENCY: the pre/post-reading split is computed from the SURVIVING set", async () => {
        /**
         * The one currency the earlier tests cannot discriminate, and it needs its own shape.
         *
         * Bind splits each intent's delta pre/post provider-reading via `isAtOrBeforeReading`,
         * which walks `op.manageableMessageIds` from a `seq`-keyed lookup built inside
         * `bindCommitCandidate`. Keyed on the staged attempt rather than the effective set, that
         * lookup sees a message the drafts beside it no longer carry — the same
         * two-representations split as B-1F, landing in the currency the transport floor reads.
         *
         * The fixtures above cannot catch it: their withheld message is FIRST in the range, so
         * including it never changes `every(ordinal <= reading)`. Here the range ENDS at the
         * message that becomes current, and the reading sits just before it — so the stale set
         * straddles the reading (post) while the surviving set does not (pre). That is the only
         * shape in which the two answers differ.
         */
        const messages = [
            userMsg("u_first", [authoredPart("EARLIEST ".repeat(20))], 50),
            asstMsg("a1", [{ type: "text", text: "FIRST REPLY ".repeat(60) }], 100),
            asstMsg("a2", [{ type: "text", text: "SECOND REPLY ".repeat(60) }], 200),
            userMsg("u_C", [authoredPart("THE INSTRUCTION ".repeat(30))], 300),
            userMsg("u_D", [authoredPart("THE LIVE ONE ".repeat(30))], 400),
            asstMsg("a_cmp", [CMP], 500),
        ]
        // msg0000 u_first · msg0001 a1 · msg0002 a2 · msg0003 u_C · msg0004 u_D · msg0005 a_cmp
        const state = stateFor(messages)
        const config = makeConfig()
        await handlePromote(cmdCtx(state, config, messages, ["msg0003"]))
        const run = await runCompress(state, messages, config, "msg0001", "msg0003", "a_cmp")
        assert.equal(run.ok, true, run.error)
        const op = stagedCompress(state)
        assert.equal(op.manageableMessageIds.includes("u_C"), true, "u_C is staged for removal")

        const live = [
            messages[0],
            messages[1],
            messages[2],
            messages[3],
            userMsg("u_mcp", [syntheticPart("RESOURCE ".repeat(40))], 500),
            asstMsg("a_exec", [EXEC], 600),
        ]
        // A-6 REWRITE (CP-040 §4.1) — same substitution, same reason. `u_C` is the last AUTHORED
        // message (u_D was dropped by cleanup); the arriving all-synthetic prompt is the turn
        // boundary but carries no instruction.
        assert.equal(getLastUserMessage(live)?.info.id, "u_mcp", "the turn boundary moved")
        assert.equal(
            getInstructionBeingExecuted(live)?.info.id,
            "u_C",
            "u_C is the instruction being executed after the transition",
        )
        // The reading sits at a2 — after every surviving target, before the withheld one.
        state.overflowBoundEffects = {
            reading: { messageId: "a2", stepFinishPartId: "sf_a2", timeCreated: 200 },
        }

        const prepared = prepareStagedQueue(
            state,
            live,
            noopLogger,
            measureMessageTokensFor(state, new Set<string>()),
        )
        const bound = bindOn(state, prepared, live, "overflow-preflight")
        assert.notEqual(bound, null, "FIXTURE GUARD: the queue must bind")
        assert.equal(
            bound.overflowEffects.projectionBase.kind,
            "provider-reading",
            "FIXTURE GUARD: the reading must actually anchor this commit, or the split is trivial",
        )

        // THE DISCRIMINATOR. Keyed on the staged set, `isAtOrBeforeReading` sees u_C at an
        // ordinal past the reading, the intent straddles it, and the whole delta is charged
        // POST-reading instead.
        assert.equal(
            bound.overflowEffects.postReadingDelta,
            0,
            "every SURVIVING target is at or before the reading, so nothing is charged post-reading",
        )
        assert.equal(
            bound.overflowEffects.preReadingDelta,
            prepared.effectiveOps[0].plannedDelta,
            "the whole RESTATED delta is established-base reduction",
        )
        assert.ok(bound.overflowEffects.preReadingDelta > 0, "and it is a real quantity, not zero")
        // RECORDED, not asserted, because it looks like a defect and is not: this figure does
        // NOT equal `ordinaryEffects.finalSignedDelta`. The two currencies legitimately differ
        // by `summaryCorrection` — the ordinary one revalues the summary at its REAL block ID
        // while the overflow split totals from the unbound plan's placeholder-valued
        // `plannedDelta` (`PLACEHOLDER_BLOCK_ID_FOR_STAGED_TOKEN_ESTIMATE`). An equality
        // assertion between them would encode the placeholder as the committed valuation, and
        // pinning their INEQUALITY would pin an incidental of the tokenizer instead.
    })

    it("ZERO SURVIVING TARGETS: the operation is DROPPED and the apply settles as a clean no-op", async () => {
        // A compress whose only removal target is the message that became current. Applying it
        // would allocate a block and inject a summary against no removal at all — net GROWTH,
        // the apply-time counterpart of the stage-time empty-removal guard.
        const { state, live } = await stageThenTransition("msg0000", "msg0000")
        const op = stagedCompress(state)
        assert.deepEqual(
            op.manageableMessageIds,
            ["u_A"],
            "FIXTURE GUARD: the op must target ONLY the message that becomes current",
        )
        assert.equal(op.manageableToolIds.length, 0, "FIXTURE GUARD: and no tool targets either")
        const summariesBefore = state.compressSummaries.length
        const nextBlockBefore = state.nextCompressBlockId

        const prepared = prepareStagedQueue(
            state,
            live,
            noopLogger,
            measureMessageTokensFor(state, new Set<string>()),
        )
        assert.equal(prepared.ops.length, 1, "the ATTEMPT was nonempty")
        assert.equal(prepared.effectiveOps.length, 0, "and every operation dropped")
        const bound = bindOn(state, prepared, live, "execute-management")
        assert.equal(bound, null, "nothing to commit, so no commit boundary is bound")
        const applied = installStagedQueue(
            state,
            prepareDegradedCommitCandidate(state, prepared, bound),
            bound,
        )

        assert.equal(applied.opCount, 0, "a zero-applied result must present opCount 0 (CP-036 §4.1)")
        assert.equal(applied.totalDelta, 0, "and claim no savings")
        assert.equal(Object.hasOwn(state.manage, "messageIds"), false, "the flat field stays absent")
        assert.equal(state.compressSummaries.length, summariesBefore, "no summary block was created")
        assert.equal(state.nextCompressBlockId, nextBlockBefore, "and no block ID was consumed")
        assert.equal(state.outputAuthority.records.length, 0, "no journal record — not even a degraded one")
        assert.equal(state.stagedOps.length, 0, "the queue still CLEARS, so it cannot re-drop forever")
        // Settlement: the attempt succeeded, so retry resolves — but nothing is credited.
        assert.equal(state.turnHasUnresolvedManagementRetry, false, "no retry is left advertised")
        assert.equal(
            qualifiesForCapacityEvidence(capturePreApplyEvidence(state, 90, "explicit"), applied.opCount),
            false,
            "and a no-op apply records no capacity evidence",
        )
    })
})

// ===========================================================================
// B-1F CALLER GUARDS — the caller-to-core edge
// ===========================================================================

describe("CP-037 B-1F — the exported production CALLERS preserve the now-current message", () => {
    /**
     * WHY THIS EXISTS SEPARATELY, and why the distinction is not pedantic.
     *
     * The section above enters at `prepareStagedQueue` / `bindPreparedQueue` /
     * `installStagedQueue` — the shared production CORE. That is genuinely stronger than B-1's
     * witness, which sat on `applyStagedQueue`, a wrapper with no production caller at all. But
     * "shared core used by production" is still not "production caller exercised", and
     * collapsing those two is the error this wave has now made twice.
     *
     * B-1F hid in exactly this seam — the caller-to-core wiring. So these three drive the
     * exported `createExecuteTool` and `applyQueueOnOverflowPreflight` themselves.
     *
     * WHAT THEY ARE MEASURED TO CATCH, stated as narrowly as the evidence supports — because an
     * evidence claim wider than what is exercised is the defect that produced this section.
     * Mutating each caller to drop `measureMessageTokensFor(state)` on its way to
     * `prepareStagedQueue` is caught HERE and by nothing else: the explicit mutation fails only
     * the explicit guard, the overflow mutation only the overflow guard, and all eight core
     * tests above survive both, because each of them passes its own measurer and so cannot
     * observe what a caller supplies. That is the caller-to-core edge, pinned.
     *
     * WHAT THEY ARE MEASURED **NOT** TO CATCH, recorded so no one infers wider cover: swapping
     * `prepared.effectiveOps` for `prepared.ops` at the live-install `withBoundEffects` call
     * survives every test here. That is not a hole in the guards — `withBoundEffects` reconciles
     * through `intentDispositions`, which reads tools and call IDs rather than the message set
     * or valuation, so for a single compress with nothing subsumed the two arrays are
     * genuinely interchangeable. The effective-set read at that site is deliberate defence
     * against a later change making it matter, not behaviour these tests can pin today.
     */
    const callerToolPart = (callID: string, tool = "read"): any => ({
        type: "tool",
        id: `p-${callID}`,
        callID,
        tool,
        state: {
            status: "completed",
            input: { filePath: `${callID}.txt` },
            output: "TOOL OUTPUT ".repeat(200),
        },
    })

    /**
     * The apply-time snapshot both callers receive. `u_A` is promoted and already staged for
     * removal; the attachment-only all-synthetic `u_mcp` is skipped by `getLastUserMessage`, so
     * `u_A` is CURRENT. `a2` carries the `compress` part the authored key resolves from and the
     * `execute-management` part CB-3 resolves from `messageID`, and the `step-finish` parts plus
     * `a1`'s `tokens` give the overflow caller a provable request tail.
     */
    function callerMessages(): any[] {
        return [
            {
                info: { id: "u_A", sessionID: SES, role: "user", time: { created: 100 } },
                parts: [
                    {
                        type: "text",
                        text: "THE EARLIER INSTRUCTION ".repeat(40),
                        id: "u_Ap",
                        messageID: "u_A",
                        sessionID: SES,
                    },
                ],
            },
            {
                info: {
                    id: "a1",
                    sessionID: SES,
                    role: "assistant",
                    time: { created: 200 },
                    tokens: { input: 900, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
                },
                parts: [
                    callerToolPart("c1"),
                    { type: "step-finish", id: "sf1", messageID: "a1", sessionID: SES },
                ],
            },
            {
                info: { id: "u_mcp", sessionID: SES, role: "user", time: { created: 300 } },
                parts: [
                    {
                        type: "text",
                        text: "RESOURCE BODY ".repeat(40),
                        synthetic: true,
                        id: "u_mcpp",
                        messageID: "u_mcp",
                        sessionID: SES,
                    },
                ],
            },
            {
                info: { id: "a2", sessionID: SES, role: "assistant", time: { created: 400 },
                    providerID: TEST_ORDINARY_READING.providerId, modelID: TEST_ORDINARY_READING.modelId },
                parts: [
                    callerToolPart("c2"),
                    {
                        type: "tool",
                        id: "p-cmp",
                        callID: "c-cmp",
                        tool: "compress",
                        state: { status: "completed", input: {}, output: "" },
                    },
                    {
                        type: "tool",
                        id: "p-exec",
                        callID: "c-exec",
                        tool: "execute-management",
                        state: { status: "completed", input: {}, output: "" },
                    },
                    { type: "step-finish", id: "sf2", messageID: "a2", sessionID: SES },
                ],
            },
        ]
    }

    /**
     * Overflow geometry copied from the shipping reset-integration fixture rather than invented:
     * boundary 250,000 minus safetyMargin 60,000 puts the trigger at 190,000, and a count of
     * 200,000 sits above it, so the preflight actually auto-applies. Each overflow test asserts
     * that precondition, so a fixture that stopped triggering fails loudly instead of passing
     * by never reaching the state it exists to exercise.
     */
    function callerConfig(): any {
        const config = makeConfig()
        config.contextAwareness.overflowProtection = {
            enabled: true,
            safetyMargin: 60_000,
            operationalRoom: 12_000,
            deprioritizeBelowTokens: 100,
            maxWithheldOutputs: 16,
            reRunSafeTools: ["read", "grep", "glob", "list"],
            excludedTools: [],
        }
        return config
    }

    function callerState(msgs: any[], config: any): any {
        const state = stateFor(msgs, config)
        state.modelContextLimit = 250_000
        state.modelInputLimit = 0
        state.contextAwareness.usableCapacity = 218_000
        state.contextAwareness.lastTokenCount = 200_000
        const reading = msgs.find((m: any) => m.info.id === "a1")
        Object.assign(reading.info, { providerID: TEST_ORDINARY_READING.providerId,
            modelID: TEST_ORDINARY_READING.modelId })
        reading.info.tokens.input = 199_900
        establishTestAcceptedReading(state, reading)
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        state.resolvedMode = "optimize"
        state.promotedCallIds.add(messageGrantKey("u_A"))
        return state
    }

    /** Stages the compress the way production would, WITH a real authored key so bind compiles. */
    function stageCompress(state: any, msgs: any[], messageIds: string[], toolIds: string[]): void {
        const authoredKey = resolveAuthoredKey(msgs, "a2", "compress")
        assert.ok(
            authoredKey,
            "FIXTURE GUARD: the authored key must resolve, or compile fails closed and bind degrades to null",
        )
        stageOperation(state, {
            tool: "compress",
            anchorMessageId: "a1",
            expandedSummary: "CONSOLIDATED SUMMARY ".repeat(20),
            consumedBlockIds: [],
            manageableToolIds: toolIds,
            manageableMessageIds: messageIds,
            preserveCallIds: [],
            outputAuthorityEvidence: { messagePreserveIds: [], externalBases: [] },
            newSummaryTokens: 120,
            liveRemoved: 4_000,
            plannedDelta: 3_880,
            guardCurrentTurn: true,
            authoredKey,
            origins: new Map(),
        } as any)
    }

    /** The explicit caller. `messageID: "a2"` resolves CB-3 to the `execute-management` part. */
    async function runExplicitCaller(state: any, msgs: any[], config: any): Promise<string> {
        const tool = createExecuteTool({
            client: makeClient(msgs),
            config,
            workingDirectory: "",
            logger: noopLogger,
            getState: () => state,
        } as any) as any
        return tool.execute({}, { sessionID: SES as any, messageID: "a2", ask: async () => {} })
    }

    /** Captures the persist-BEFORE-install sidecar bytes the explicit caller writes. */
    async function capturingPersist<T>(run: () => Promise<T>): Promise<{ out: T; persisted: any }> {
        let captured: string | null = null
        __setPhysicalWriteForTests(async (_tmp, _file, content) => {
            captured = content
        })
        try {
            const out = await run()
            assert.ok(captured, "FIXTURE GUARD: the caller must have persisted a candidate")
            return { out, persisted: JSON.parse(captured as unknown as string) }
        } finally {
            __setPhysicalWriteForTests(async () => {})
        }
    }

    const exactRecords = (journal: any[]): any[] =>
        (journal ?? []).filter((r: any) => r.kind === "exact-compress")

    it("CALLER createExecuteTool: live AND persisted exact records both spare the current message", async () => {
        const msgs = callerMessages()
        const config = callerConfig()
        const state = callerState(msgs, config)
        stageCompress(state, msgs, ["u_A", "a1"], ["c1"])

        const { persisted } = await capturingPersist(() => runExplicitCaller(state, msgs, config))

        const live = exactRecords(state.outputAuthority.records)
        assert.equal(live.length, 1, "FIXTURE GUARD: the caller must have bound an exact record")
        assert.equal(
            live[0].omittedMessageIds.includes("u_A"),
            false,
            "the LIVE record must not omit the instruction being executed",
        )
        assert.equal(live[0].omittedMessageIds.includes("a1"), true, "POSITIVE CONTROL: the range IS omitted")

        // The persisted candidate is written BEFORE the live mutation, so a defect here survives
        // a restart even when live state is correct. Only the caller reaches this ordering.
        const saved = exactRecords(persisted.graph.records)
        assert.equal(saved.length, 1, "FIXTURE GUARD: the sidecar must carry the exact record")
        assert.equal(
            saved[0].omittedMessageIds.includes("u_A"),
            false,
            "the PERSISTED record must not omit it either",
        )
        assert.equal(saved[0].omittedMessageIds.includes("a1"), true)

        // THE CALLER-SUPPLIED MEASURER, pinned two-sidedly. The staged operation planned a
        // 3,880 delta over three targets; withholding u_A must restate that DOWNWARD by the
        // message's measured weight, and the measurer reaches the core only because this caller
        // passes it. A caller that dropped it would take the DD-5 rung and claim ZERO (upper
        // bound catches that); a caller that inherited the staged figure would claim the full
        // 3,880 (lower bound catches that). Asserting only topology would miss both.
        const baseline = state.contextAwareness.postManagementBaseline
        assert.equal(baseline?.active, true, "a real apply arms the baseline")
        assert.ok(
            baseline.baselineCount < 200_000,
            "a reduction WAS claimed, so the caller supplied the measurer rather than taking the DD-5 rung",
        )
        assert.ok(
            baseline.baselineCount > 200_000 - 3_880,
            "and it is SMALLER than the staged delta, so the valuation was restated rather than inherited",
        )
    })

    it("CALLER applyQueueOnOverflowPreflight: the bound record and the same-transform render both spare it", async () => {
        const msgs = callerMessages()
        const config = callerConfig()
        const state = callerState(msgs, config)
        stageCompress(state, msgs, ["u_A", "a1"], ["c1"])

        const applied = applyQueueOnOverflowPreflight(
            state,
            config,
            noopLogger,
            msgs,
            new Set<string>(),
        )

        assert.ok(applied, "PRECONDITION: the projection was over trigger, so the queue auto-applied")
        assert.equal(applied.opCount, 1, "one operation applied")
        const records = exactRecords(state.outputAuthority.records)
        assert.equal(records.length, 1, "FIXTURE GUARD: overflow must have bound an exact record")
        assert.equal(
            records[0].omittedMessageIds.includes("u_A"),
            false,
            "overflow's record must not omit the instruction being executed",
        )

        // Overflow removes LATER IN THE SAME TRANSFORM, so the rendered consequence is immediate.
        const rendered = msgs.map((m: any) => ({ ...m, parts: [...m.parts] }))
        applyManagement(state, noopLogger, config, rendered)
        assert.ok(
            rendered.some((m: any) => m.info.id === "u_A"),
            "and the rendered request still carries it",
        )
        assert.equal(
            rendered.some((m: any) => m.info.id === "a1"),
            false,
            "POSITIVE CONTROL: the rest of the range really was compressed",
        )

        // The same two-sided measurer pin as the explicit guard, on the path where a bad
        // valuation does the most damage: overflow reports its post-apply count from these
        // deltas, so crediting a message that is still present under-reports the request.
        assert.ok(
            applied.totalDelta > 0,
            "a reduction WAS claimed, so this caller supplied the measurer rather than taking the DD-5 rung",
        )
        assert.ok(
            applied.totalDelta < 3_880,
            "and it is SMALLER than the staged delta, so the valuation was restated rather than inherited",
        )
    })

    it("CALLER createExecuteTool, ALL targets excluded: reports zero and arms no baseline, live or persisted", async () => {
        const msgs = callerMessages()
        const config = callerConfig()
        const state = callerState(msgs, config)
        // Only the message that is current, and no tool targets — nothing survives exclusion.
        stageCompress(state, msgs, ["u_A"], [])

        const { out, persisted } = await capturingPersist(() =>
            runExplicitCaller(state, msgs, config),
        )

        // BLOCK 27 — the count survives, in the measured-outcome line's own noun.
        assert.match(String(out), /\b0 ops\b/, "the agent is told zero operations applied")
        assert.equal(exactRecords(state.outputAuthority.records).length, 0, "no exact record was written")
        assert.equal(state.outputAuthority.records.length, 0, "and no degraded record either")
        assert.equal(state.stagedOps.length, 0, "the queue still clears")
        // NEGATIVE CLAIMS ON A CALIBRATED PATH. An earlier draft of these two read
        // `state.postManagementBaseline` — one level too shallow, where the value is always
        // `undefined`, so `?? false` made both assertions pass no matter what the code did.
        // They are the exact defect class this wave keeps meeting: a check that cannot fail.
        // The path below is the one the explicit-caller guard above asserts is ACTIVE after a
        // real apply, so that test is the positive control for this one's absence claim.
        assert.equal(
            state.contextAwareness.postManagementBaseline?.active ?? false,
            false,
            "no LIVE baseline is armed for an apply that removed nothing",
        )
        assert.equal(
            persisted.contextAwareness?.postManagementBaseline?.active ?? false,
            false,
            "and none is persisted either — the two sites must agree",
        )
    })
})

// ===========================================================================
// A-6 — the guarantee is `resolveRange`'s filter, NOT the class predicate
// ===========================================================================

describe("CP-037 A-6 / CP-040 §4.1 — what `resolveRange` drops, and what it deliberately no longer drops", () => {
    /**
     * A-6's original claim: ICM-owned AND machine-emitted user messages never reach the veto,
     * because `resolveRange` drops them before it. The mechanism is still the point — asserting
     * `isIgnoredUserMessage(x) === true` pins the filter's INPUT and would miss a destructive
     * regression, so these tests drive a real range and assert membership.
     *
     * CP-040 §4.1 SPLITS THE CONJUNCTION, and that is the whole proposal in one fixture. "ICM's
     * own" and "machine-emitted" were treated as one class because `isIgnoredUserMessage` asked
     * *"is every part synthetic?"* as a proxy for *"did ICM build this?"*. They are different
     * questions. `resolveRange` now filters on `isVisibleHostUserMessage`, so:
     *
     *   - ICM-owned messages  -> still dropped, now by IDENTITY (`isIcmGeneratedMessage`)
     *   - all-ignored messages -> still dropped, by their own clause
     *   - host all-synthetic  -> ADMITTED, by design (§0.2 root repair, §3.1.3 default)
     *
     * An async callback is host content the model pays for on every request; dropping it was
     * never protection, it was blindness. Admitted, it fails the authored-class veto below and
     * so becomes ordinary message-scale manageable content — exactly §3.1.3's default.
     *
     * THE FIXTURE GAP THIS ALSO CLOSES: the previous version claimed to guard "ICM-owned" but
     * contained no ICM-owned message — it used an all-ignored HOST message as a stand-in, so the
     * identity guarantee was never exercised. `u_icm` below is a real one, and under the new
     * predicate it is the case that would break first if ownership were ever re-proxied.
     */
    const withMachineMessages = (): any[] => [
        userMsg("u_first", [authoredPart()], 100),
        asstMsg("a1", [{ type: "text", text: "FIRST REPLY ".repeat(60) }], 200),
        // An async Task callback: all-synthetic, HOST-produced (CP-040's population).
        userMsg("u_callback", [syntheticPart("<task_result>child finished</task_result>")], 300),
        // All-ignored host message.
        userMsg("u_notice", [ignoredPart("[icm] compressed 3 messages")], 400),
        // ICM's OWN injected message. `isIcmGeneratedMessage` reads the `msg_icm_summary` ID
        // prefix that `createSyntheticUserMessage` mints for U1, U2 and summary carriers.
        userMsg("msg_icm_summary_0123456789abcdef", [syntheticPart("[icm] U2 notice")], 450),
        asstMsg("a2", [{ type: "text", text: "SECOND REPLY ".repeat(60) }], 500),
        userMsg("u_current", [authoredPart("THE LIVE INSTRUCTION ".repeat(40))], 600),
    ]
    // msg0000 u_first · msg0001 a1 · msg0002 u_callback · msg0003 u_notice ·
    // msg0004 msg_icm_summary_* · msg0005 a2 · msg0006 u_current
    const ICM_OWNED = "msg_icm_summary_0123456789abcdef"

    it("drops ICM-owned and all-ignored, and ADMITS the host callback — the MECHANISM", async () => {
        const messages = withMachineMessages()
        const state = stateFor(messages)
        const config = makeConfig()

        const run = await runCompress(state, messages, config, "msg0000", "msg0005")

        assert.equal(run.ok, true, run.error)
        const op = stagedCompress(state)
        assert.ok(op, "compress staged")
        assert.equal(op.manageableMessageIds.includes(ICM_OWNED), false, "ICM-owned dropped")
        assert.equal(op.manageableMessageIds.includes("u_notice"), false, "all-ignored dropped")
        // CP-040's reversal, stated as an assertion rather than left implicit: the host callback
        // is real content and is now reachable.
        assert.equal(op.manageableMessageIds.includes("u_callback"), true, "host callback ADMITTED")
        // POSITIVE CONTROL: the exact selected set, so the three assertions above cannot pass
        // against an empty or mis-ordered collection. `u_first` is absent because the authored
        // veto fires on it, not because the range missed it.
        assert.deepEqual(op.manageableMessageIds, ["a1", "u_callback", "a2"])
    })

    it("drops ICM-owned even under allPromoted — the filter precedes every promotion read", async () => {
        // The stronger claim, and the one that makes the identity guarantee unconditional:
        // `resolveRange` runs before any `allPromoted`/grant consultation, so reset cannot reach
        // ICM's own messages either.
        const messages = withMachineMessages()
        const state = stateFor(messages)
        const config = makeConfig()
        state.allPromoted = true

        const run = await runCompress(state, messages, config, "msg0000", "msg0005")

        assert.equal(run.ok, true, run.error)
        const op = stagedCompress(state)
        assert.ok(op, "compress staged")
        assert.equal(op.manageableMessageIds.includes(ICM_OWNED), false, "ICM-owned still dropped")
        assert.equal(op.manageableMessageIds.includes("u_notice"), false)
        // CONTROL, and it is what makes the absences meaningful: under the SAME allPromoted state
        // a genuinely authored user message IS selected, so the instrument can add user messages
        // to this set — the dropped ones are absent because they were filtered, not because
        // nothing was added.
        assert.equal(op.manageableMessageIds.includes("u_first"), true, "authored one IS selected")
    })

    it("ICM-owned cannot be named as a range boundary; the host callback now can", async () => {
        // `buildBoundaryReferenceLookup` applies the same filter, so addressability follows
        // membership — a second, independent expression of the split.
        const messages = withMachineMessages()

        const icmBoundary = await runCompress(
            stateFor(messages),
            messages,
            makeConfig(),
            "msg0004",
            "msg0005",
        )
        assert.equal(icmBoundary.ok, false, "an ICM-owned message must not resolve as a boundary")

        // POSITIVE CONTROL for the negative above: the identical call shape with the host
        // callback as its start DOES resolve, so the rejection is the ownership filter firing
        // rather than the range machinery failing for some unrelated reason.
        const hostBoundary = await runCompress(
            stateFor(messages),
            messages,
            makeConfig(),
            "msg0002",
            "msg0005",
        )
        assert.equal(hostBoundary.ok, true, hostBoundary.error)
    })
})

// ===========================================================================
// C-6 / C-6.1 — the two prompt passages, gated by DIFFERENT means
// ===========================================================================

const renderWith = (protectedUserMessages: boolean): string =>
    renderSystemPrompt({
        distill: true,
        compress: true,
        prune: true,
        executeManagement: true,
        contextAwareness: true,
        modeOptimize: true,
        protectedUserMessages,
    })

describe("CP-037 C-6.1 — the protected-user-messages conditional", () => {
    it("T-10: the system.md scrutiny passage renders when protection is ON", () => {
        assert.match(renderWith(true), /\*\*User-authored messages are protected\.\*\*/)
        assert.match(renderWith(true), /the work it governs is open/)
        assert.match(renderWith(true), /reachable by compress alone/)
    })

    it("T-10: the passage is ABSENT from the rendered prompt when protection is OFF", () => {
        const off = renderWith(false)
        assert.equal(off.includes("User-authored messages are protected"), false)
        // A categorical class declaration is not merely over-strong under `false`; it is pure
        // noise, so the right behavior is removing it entirely rather than hedging it.
        assert.equal(off.includes("warrants enhanced scrutiny"), false)
    })

    it("the conditional TAG never ships as literal text under either configuration", () => {
        // The failure mode a new tag introduces: an unrecognized tag is left verbatim in the
        // template and reaches the model as markup.
        for (const flag of [true, false]) {
            const rendered = renderWith(flag)
            assert.equal(rendered.includes("<protected-user-messages>"), false, `flag=${flag}`)
            assert.equal(rendered.includes("</protected-user-messages>"), false, `flag=${flag}`)
        }
    })

    it("the generalized promotion clause renders under BOTH — it is grammar, not policy", () => {
        // Clause 1 is deliberately NOT gated: it states the promotion GRAMMAR over every
        // protected class, so enumerating or gating it would go stale the moment a new
        // protected class lands.
        for (const flag of [true, false]) {
            assert.match(
                renderWith(flag),
                /promotes all protected content within that message, or the message itself if it is protected/,
                `flag=${flag}`,
            )
        }
    })

    it("the shipped system.md edit carries all three owners' clauses", () => {
        // Shared span, three owners (Option C): CP-037's generalized clause 1, CP-033's `b3`
        // clause, CP-040's async clause. Each lands with its own CP, and a shipped edit must
        // never introduce a clause whose capability has not landed.
        //
        // This assertion has now flipped TWICE, and the direction is the whole point both times.
        // CP-033 UPDATED rather than deleted it when the `b3` clause went absent -> PRESENT,
        // because the capability it describes landed with it (`icm-cmd promote bN`, and compress
        // `replace`). CP-040 lane B8 flips the async clause the same way: S40-2 composed clause 3
        // onto the shipped span only once region addressing, message-ref promotion and the body
        // tools were live.
        //
        // The predecessor predicted this exactly — "it will fail loudly and usefully when CP-040
        // lands, which is the signal to compose its clause in, not breakage to route around."
        // It did, and it was. The test kept doing its job right up to the moment it was satisfied,
        // which is why the flip is recorded here rather than the assertion quietly relaxed.
        const rendered = renderWith(true)
        assert.equal(rendered.includes("promotes all protected content within that message"), true)
        assert.equal(rendered.includes("a block ref (`b3`) promotes that block"), true)
        assert.equal(rendered.includes("async Task callback's message ref"), true)
    })

    it("T-10: compress.md's sentence is CONDITION-SCOPED, not gated — it renders either way", () => {
        // The mechanism differs per surface and a test asserting both passages vanish under
        // `false` would encode the wrong one. `compress.md` ships inside the compress TOOL
        // DESCRIPTION, a module-level constant evaluated before config exists, so no gate can
        // reach it (SAMS :1002). Condition-scoped prose is true under both configurations.
        //
        // CP-ctx-062 §3.2 C re-homed the sentence in the description's **Anchors** contract, still
        // condition-scoped ("a protected user-authored message"). Its promote-to-fold half moved to
        // where promotion is taught and can be gated: the system prompt's scrutiny passage
        // ("A promoted one is reachable by compress alone.", pinned by the T-10 tests above).
        const spec = loadPrompt("compress-tool-spec")
        assert.match(
            spec,
            /A protected asynchronous Task callback, or a protected user-authored message, stays whole\./,
        )
        assert.equal(spec.includes("<protected-user-messages>"), false, "no tag in a tool spec")
        assert.equal(
            spec.includes("Where a user-authored message in a range is protected"),
            false,
            "the retired sentence is gone, not kept beside its replacement",
        )
    })

    it("compress.md states the behavior directly, not by reference to task returns", () => {
        // Decoupled deliberately: task-return protection does not own user-message protection,
        // and coupling the two would make this guidance fragile to a change in the other.
        const spec = loadPrompt("compress-tool-spec")
        assert.equal(spec.includes("the same way a task return does"), false)
    })
})

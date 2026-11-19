/**
 * CP-ctx-061 — compress `preserve` resolves IDENTITY, not body-tool ADMISSION.
 *
 * THE DEFECT. `compress.ts` resolved a compound-ref `preserve` through `state.manageableIdMap`.
 * That map answers *"may extract-distill or prune modify this output's interior?"* — body
 * admission. `preserve` asks *"should this output survive when its containing message range is
 * replaced?"* — compression identity. `inject.ts` deliberately excludes unpromoted body-protected
 * outputs from that map, so the outputs an agent most wants to keep were exactly the ones the
 * lookup made unpreservable, and the error said `not found in range` when the output was in range,
 * visible, and explicitly NOT compress-protected.
 *
 * THE DISCRIMINATING FIXTURE is one output that is S-protected and C-unprotected at once: a
 * `skill` output under the default lists (`tools.settings.protectedTools` holds `skill`;
 * `tools.compress.protectedTools` holds only `task`). Before this CP it was unpreservable; after
 * it, preservable — while the body map and the grant store are untouched, which is what proves the
 * relation separation rather than a widened admission.
 *
 * WHAT EACH BLOCK PINS:
 *   T-1  real producer boundary — the S=1/C=0 output preserves, map/grants unmutated
 *   T-3  identity grammar and the five exact diagnostic bodies, through BOTH consumers
 *   T-4  current-parent gates versus body form
 *   T-10 one sibling decode per reached parent, observed without production telemetry
 *   T-1J CP-ctx-060 addendum — T-1's SIBLING POPULATION: an output absent from the body map
 *        because it is ICM's OWN MANAGED CONTENT (`journal-body`, ungranted) rather than because
 *        of its tool name. This is the population the field failure was drawn from, and T-1's
 *        `skill` fixture does not cover it: `skill` is excluded by NAME, a journal body by FORM.
 *        The resolver reads neither the map nor any authority, so it passes on this branch — the
 *        point is to pin behaviour that is currently correct but untested, in the exact shape
 *        that failed on canonical `54a33bc`.
 *
 * NOTE ON MUTATIONS. The restoring mutations this CP names (`manageableIdMap.get(ref)`;
 * removing `isMessageOutsideModelView`; dispatching on `classifyCompoundRefFragment` before the
 * concrete lookup) are applied to SOURCE during calibration, not encoded here. The assertions
 * below are written so each one dies under its mutation; the kill counts are recorded in the
 * implementation report.
 */
import { describe, it, before, after } from "node:test"
import assert from "node:assert/strict"
import {
    createTestSessionState as createRawSessionState,
    establishTestOrdinaryEpoch,
    TEST_EXACT_READING,
} from "./ordinary-epoch-fixture.js"
import { createCompressTool } from "./kernel-tool-context.js"
import { insertManagementContext } from "../lib/messages/inject.js"
import { assignMessageRefs } from "./message-refs-fixture.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"
import { buildRawMessageIndex } from "../lib/messages/active-representation.js"
import { buildManagementActiveView } from "../lib/messages/target-classification.js"
import { createToolOutputRefResolver } from "../lib/messages/tool-output-ref-resolution.js"
import {
    mintCallIdFragment,
    resolveCallIdFragment,
    resolveCallIdFragmentDetailed,
} from "../lib/ref-grammar.js"
import { compoundRefFragmentKind } from "../lib/messages/utils.js"
import { handlePromote } from "../lib/commands/promote.js"
import { rm } from "node:fs/promises"
import { tmpdir } from "os"
import { join } from "node:path"
import { withLegacyProtection } from "./legacy-protection-fixture.js"

const TEST_XDG = join(tmpdir(), `icm-cp061-${process.pid}-${Date.now()}`)
process.env.XDG_DATA_HOME = TEST_XDG
after(async () => {
    await rm(TEST_XDG, { recursive: true, force: true })
})

const SES = "ses_cp061_preserve_identity"

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
}

/** `call_` prefix so the mint yields the six characters after it — the ref an agent would type. */
const SKILL = "call_skill0aaaaaa" // → msg0001-skill0 : S-protected, C-UNprotected
const SIB = "call_sib000bbbbbb" // → msg0001-sib000 : ordinary sibling in the same parent
const GONE = "call_gone00cccccc" // → msg0002-gone00 : ordinary, in a removable message
const SKILL_REF = "msg0001-skill0"
const SIB_REF = "msg0001-sib000"
const GONE_REF = "msg0002-gone00"

const PROMPT_FIELDS = {
    agent: "build",
    model: { providerID: "anthropic", modelID: "claude-opus-5" },
}

const toolPart = (callID: string, tool: string, output: string, messageID: string): any => ({
    type: "tool",
    id: `p-${callID}`,
    callID,
    tool,
    messageID,
    sessionID: SES,
    state: { status: "completed", input: { filePath: `${callID}.txt` }, output },
})

const textPart = (id: string, messageID: string, text: string): any => ({
    type: "text",
    text,
    id,
    messageID,
    sessionID: SES,
})

function assistant(id: string, created: number, parts: any[]): any {
    return {
        info: { id, sessionID: SES, role: "assistant", time: { created } },
        parts: [...parts, { type: "step-finish", id: `sf-${id}`, messageID: id, sessionID: SES }],
    }
}

function human(id: string, created: number, text: string): any {
    return {
        info: { id, sessionID: SES, role: "user", time: { created }, ...PROMPT_FIELDS },
        parts: [textPart(`${id}_p`, id, text)],
    }
}

/**
 * msg0000 u_first   (authored) — range start
 * msg0001 a1                   — SKILL (S=1/C=0) beside its ordinary sibling SIB
 * msg0002 a2                   — GONE; removable
 * msg0003 a3                   — the authoring message, OUTSIDE the range
 * msg0004 u_current (authored)
 */
function conversation(): any[] {
    return [
        human("u_first", 100, "EARLIER INSTRUCTION ".repeat(40)),
        assistant("a1", 200, [
            textPart("a1_t", "a1", "FIRST REPLY ".repeat(40)),
            toolPart(SKILL, "skill", "SKILL OUTPUT ".repeat(40), "a1"),
            toolPart(SIB, "read", "SIBLING OUTPUT ".repeat(40), "a1"),
        ]),
        assistant("a2", 300, [
            textPart("a2_t", "a2", "SECOND REPLY ".repeat(40)),
            toolPart(GONE, "read", "GONE OUTPUT ".repeat(40), "a2"),
        ]),
        assistant("a3", 400, [toolPart("c-cmp", "compress", "", "a3")]),
        human("u_current", 500, "THE LIVE INSTRUCTION ".repeat(40)),
    ]
}

function makeConfig(): any {
    const config: any = withLegacyProtection(deepCloneConfig(defaultConfig))
    config.contextAwareness.mode = "optimize"
    config.contextAwareness.stepProtection = 0
    config.compactionAuto = false
    return config
}

function stateFor(messages: any[]): any {
    const state: any = createRawSessionState()
    state.sessionId = SES
    establishTestOrdinaryEpoch(state, TEST_EXACT_READING)
    state.agentName = "test-agent"
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    state.contextAwareness.managementPhaseShown = true
    state.contextAwareness.lastTokenCount = 200_000
    state.contextAwareness.lastUsagePct = 80
    state.contextAwareness.usableCapacity = 218_000
    state.modelContextLimit = 250_000
    state.modelInputLimit = 0
    state.resolvedMode = "optimize"
    state.phaseReason = "agent-initiated"
    state.managementListInitialized = false
    state.manageableIdMapFrozen = false
    for (const callID of [SKILL, SIB, GONE]) {
        state.toolParameters.set(callID, {
            tool: callID === SKILL ? "skill" : "read",
            parameters: { filePath: `${callID}.txt` },
            step: 0,
            tokenCount: 500,
        })
        state.toolIdList.push(callID)
    }
    void messages
    return state
}

function makeClient(messages: any[]): any {
    return {
        session: { messages: async () => ({ data: messages }), prompt: async () => {} },
        tui: { showToast: async () => {} },
    }
}

/**
 * Runs the REAL injection (which builds the body map) and returns the REAL compress tool.
 *
 * `prepare` runs AFTER the state exists and BEFORE injection, which is the only window where a
 * fixture can change what the body map will be built FROM. T-1J uses it to record a real
 * extract-distill revision, so `buildManagementActiveView` inside injection materializes a
 * `journal-body` and `bodyFormEligible` (`inject.ts:574`) declines to admit its ref.
 */
function scene(prepare?: (state: any) => void) {
    const raw = conversation()
    const presented = conversation()
    const state = stateFor(presented)
    const config = makeConfig()
    prepare?.(state)
    assignMessageRefs(state, presented as any)
    insertManagementContext(state, config, noopLogger, presented as any)
    const tool = createCompressTool({
        client: makeClient(raw),
        config,
        workingDirectory: "",
        logger: noopLogger,
        getState: () => state,
    } as any) as any
    return { raw, presented, state, config, tool }
}

async function compressWith(
    s: ReturnType<typeof scene>,
    preserve: string[],
    startId = "msg0000",
    endId = "msg0002",
): Promise<{ ok: boolean; error?: string }> {
    try {
        await s.tool.execute(
            {
                topic: "Range Summary",
                content: { startId, endId, summary: "a short consolidated summary of the range" },
                ...(preserve.length > 0 ? { preserve } : {}),
            },
            { sessionID: SES as any, messageID: "a3", ask: async () => {} },
        )
        return { ok: true }
    } catch (e: any) {
        return { ok: false, error: e?.message ?? String(e) }
    }
}

// ===========================================================================
// T-1 — REAL PRODUCER BOUNDARY
// ===========================================================================

describe("CP-ctx-061 T-1 — an S-protected / C-unprotected output preserves by identity", () => {
    it("FIXTURE GUARD: the skill output is displayed, ABSENT from the body map, and ungranted", () => {
        const s = scene()
        // The premise of this whole file. If the skill output were IN the body map, every
        // assertion below would pass under the old coupling too and discriminate nothing.
        assert.equal(
            s.state.manageableIdMap.has(SKILL_REF),
            false,
            `the fixture requires ${SKILL_REF} to be body-protected and therefore absent from ` +
                `manageableIdMap. Map held: [${[...s.state.manageableIdMap.keys()].join(", ")}]`,
        )
        // ... while its ordinary sibling IS admitted, proving the map was built at all. Without
        // this control an empty map would satisfy the assertion above for the wrong reason.
        assert.equal(
            s.state.manageableIdMap.has("msg0001-sib000"),
            true,
            "the ordinary sibling must be admitted, or the map never got built",
        )
        assert.equal(s.state.promotedCallIds.size, 0, "no grant is in play")
        assert.equal(
            s.config.tools.compress.protectedTools.includes("skill"),
            false,
            "skill must be C-UNPROTECTED, or preservation would be moot",
        )
    })

    it("preserves the body-protected output without mutating the map or the grant store", async () => {
        const s = scene()
        const mapBefore = JSON.stringify([...s.state.manageableIdMap.entries()])
        const grantsBefore = JSON.stringify([...s.state.promotedCallIds])

        const result = await compressWith(s, [SKILL_REF])

        assert.equal(result.ok, true, `preserve must resolve, but threw: ${result.error}`)
        const staged: any = s.state.stagedOps[0]
        assert.equal(staged?.tool, "compress")
        assert.deepEqual(staged.preserveCallIds, [SKILL])
        assert.deepEqual(staged.preserveRefLabels, [{ ref: SKILL_REF, callID: SKILL }])

        // RELATION SEPARATION: preserving grants no body authority and mints no promotion.
        assert.equal(
            JSON.stringify([...s.state.manageableIdMap.entries()]),
            mapBefore,
            "preserve must not write the body map",
        )
        assert.equal(
            JSON.stringify([...s.state.promotedCallIds]),
            grantsBefore,
            "preserve must not mint a grant",
        )
    })

    it("CONFUSABLE CONTROL: without preserve the same output is an ordinary compress candidate", async () => {
        const s = scene()
        const result = await compressWith(s, [])
        assert.equal(result.ok, true, `unpreserved compress must stage: ${result.error}`)
        const staged: any = s.state.stagedOps[0]
        assert.deepEqual(staged.preserveCallIds, [], "nothing preserved")
        // The parent is removable when nothing holds it — so the preserved case above is
        // SELECTION, not merely syntax acceptance.
        assert.equal(
            staged.manageableMessageIds.includes("a1"),
            true,
            "unpreserved, the parent is in the removal set",
        )
    })

    it("a preserved parent is EXCLUDED from the removal set", async () => {
        const s = scene()
        await compressWith(s, [SKILL_REF])
        const staged: any = s.state.stagedOps[0]
        assert.equal(
            staged.manageableMessageIds.includes("a1"),
            false,
            "the preserved output's parent must not be staged for removal",
        )
        assert.equal(
            staged.manageableMessageIds.includes("a2"),
            true,
            "but an unheld message in range still is",
        )
    })
})

// ===========================================================================
// T-1J — CP-ctx-060 ADDENDUM: T-1's SIBLING POPULATION (ICM's OWN managed content)
//
// T-1's discriminating fixture is excluded from the body map by its tool NAME (`skill` ∈ S). This
// block's is excluded by its FORM: an output ICM already extract-distilled is a `journal-body`,
// and `bodyFormEligible` (`inject.ts:574`) declines to admit it without a re-refinement grant
// whatever its name. Same absence from `manageableIdMap`, different relation — and it is the
// population the CP-ctx-060 field failure was drawn from.
//
// The resolver consults neither the map nor any authority, so these pass on this branch already.
// That is the point: the shape that failed on canonical `54a33bc` had no test of its own.
// ===========================================================================

describe("CP-ctx-060 addendum T-1J — a JOURNAL BODY preserves by identity, as T-1's skill does", () => {
    /** Record a real extract-distill revision on SIB, the ordinary `read` output inside `a1`. */
    const distillSib = (state: any): void => {
        state.outputAuthority.outputs.revisions[SIB] = {
            renderFrom: 0,
            revisions: [
                {
                    representation: { kind: "extract-distill", text: "REFINED SIBLING BODY" },
                    commit: { kind: "legacy-unanchored" },
                    source: "extract-distill",
                },
            ],
        }
    }

    it("FIXTURE GUARD: SIB is a real `journal-body`, ABSENT from the body map, and ungranted", () => {
        const s = scene(distillSib)
        const active: any = buildManagementActiveView(s.state, s.presented as any, [SIB, GONE])

        assert.equal(
            active.get(SIB).kind,
            "journal-body",
            "the PRODUCTION materializer decides the form — the fixture only records the revision, " +
                "so this guard tests the premise against real code rather than against itself",
        )
        assert.equal(active.get(GONE).kind, "raw-terminal", "CONTROL: an untouched body stays raw")
        assert.equal(
            s.state.manageableIdMap.has(SIB_REF),
            false,
            `${SIB_REF} must be absent from the body map. Map held: ` +
                `[${[...s.state.manageableIdMap.keys()].join(", ")}]`,
        )
        assert.equal(
            s.state.manageableIdMap.has(GONE_REF),
            true,
            "an ordinary sibling must be admitted, or the map never got built and the assertion " +
                "above would hold for the wrong reason",
        )
        assert.equal(s.state.promotedCallIds.size, 0, "no grant is in play")
        assert.equal(
            s.config.tools.settings.protectedTools.includes("read"),
            false,
            "and `read` is NOT body-protected by NAME — which is exactly what makes this a " +
                "different population from T-1's `skill`, rather than the same test twice",
        )
    })

    it("preserves ICM's own managed content without mutating the map or the grant store", async () => {
        const s = scene(distillSib)
        const mapBefore = JSON.stringify([...s.state.manageableIdMap.entries()])
        const grantsBefore = JSON.stringify([...s.state.promotedCallIds])

        const result = await compressWith(s, [SIB_REF])

        assert.equal(result.ok, true, `preserve must resolve, but threw: ${result.error}`)
        const staged: any = s.state.stagedOps[0]
        assert.deepEqual(staged.preserveCallIds, [SIB])
        assert.deepEqual(staged.preserveRefLabels, [{ ref: SIB_REF, callID: SIB }])
        assert.equal(
            staged.manageableMessageIds.includes("a1"),
            false,
            "the preserved output's parent is held OUT of the removal set — selection, not mere " +
                "acceptance of a well-formed string",
        )
        assert.equal(
            JSON.stringify([...s.state.manageableIdMap.entries()]),
            mapBefore,
            "RELATION SEPARATION: preserving a journal body writes no body admission",
        )
        assert.equal(
            JSON.stringify([...s.state.promotedCallIds]),
            grantsBefore,
            "and mints no re-refinement grant — the output stays body-protected",
        )
    })

    it("CONFUSABLE NEGATIVE CONTROL: the same ref, parent OUT of range, must still be refused", async () => {
        // Same string, same form, same absence from the body map — only the RANGE differs. If
        // `preserve` were acceptance-by-syntax rather than resolution, this would pass too and the
        // success above would discriminate nothing.
        const s = scene(distillSib)
        const refused = await compressWith(s, [SIB_REF], "msg0002", "msg0002")
        assert.equal(refused.ok, false, "a parent outside the range cannot be preserved")
        assert.equal(s.state.stagedOps.length, 0, "and nothing is staged")

        // INSTRUMENT CHECK: that same range, with no preserve, must SUCCEED — otherwise the
        // refusal above would be about the range's shape and would prove nothing about the ref.
        const control = scene(distillSib)
        const accepted = await compressWith(control, [], "msg0002", "msg0002")
        assert.equal(
            accepted.ok,
            true,
            `the range itself must be compressible, or the refusal is not attributable to the ` +
                `preserved ref: ${accepted.error}`,
        )
    })
})

// ===========================================================================
// T-3 — IDENTITY GRAMMAR AND THE FIVE EXACT BODIES
// ===========================================================================

describe("CP-ctx-061 T-3 — the detailed matcher projects the incumbent exactly", () => {
    it("resolved / not-found / ambiguous(count) agree with the string-or-null projection", () => {
        const a = "call_01NFqKaaaa"
        const b = "call_01NFqKbbbb"
        // Ambiguity is COUNTED now, where the projection could only say null.
        const ambiguous = resolveCallIdFragmentDetailed("01NFqK", [a, b])
        assert.deepEqual(ambiguous, { kind: "ambiguous", candidateCount: 2 })
        assert.equal(resolveCallIdFragment("01NFqK", [a, b]), null, "projection unchanged")

        const resolved = resolveCallIdFragmentDetailed("01NFqKa", [a, b])
        assert.deepEqual(resolved, { kind: "resolved", callID: a })
        assert.equal(resolveCallIdFragment("01NFqKa", [a, b]), a)

        assert.deepEqual(resolveCallIdFragmentDetailed("zzzzzz", [a]), { kind: "not-found" })
        assert.equal(resolveCallIdFragment("zzzzzz", [a]), null)

        // Below the floor is a zero-match verdict, not a distinct third state.
        assert.deepEqual(resolveCallIdFragmentDetailed("01NFq", [a]), { kind: "not-found" })
        assert.equal(resolveCallIdFragment("01NFq", [a]), null)
    })

    it("LOOKUP BEFORE KIND: region-SHAPED fragments that name real outputs resolve, in both consumers", () => {
        // The two canonical witnesses from `tests/compound-refs.test.ts:373-424`. They live in
        // SEPARATE parents, and that is a fixture PREMISE rather than an arrangement of
        // convenience: a mint is computed against its own message's sibling list, so
        // `task_r` only names `toolu_task_resultXXXX` where that output is the message's own
        // population. Putting all three in one parent would make `task_r` a genuine three-way
        // prefix ambiguity — the resolver would be right to refuse it, and the test would be
        // asserting a mint premise its own fixture contradicts.
        const m1Siblings = ["toolu_task_result", "toolu_task_resultX"]
        const m2Siblings = ["toolu_task_resultXXXX"]

        assert.equal(mintCallIdFragment(m1Siblings[0], m1Siblings), "task_result")
        assert.equal(mintCallIdFragment(m2Siblings[0], m2Siblings), "task_r")
        // Both mint to something the GRAMMAR calls a region tag. That is the whole point:
        // a resolver dispatching on kind would refuse an output that demonstrably exists.
        assert.equal(compoundRefFragmentKind("msg0001-task_result"), "region")
        assert.equal(compoundRefFragmentKind("msg0002-task_r"), "region")

        const messages = [
            human("u0", 100, "instruction"),
            assistant("m1", 200, m1Siblings.map((c) => toolPart(c, "read", c, "m1"))),
            assistant("m2", 300, m2Siblings.map((c) => toolPart(c, "read", c, "m2"))),
        ]
        const raw = buildRawMessageIndex(messages as any)
        const resolver = createToolOutputRefResolver({
            messageIdsByRef: new Map([
                ["msg0001", "m1"],
                ["msg0002", "m2"],
            ]),
            raw,
        })

        for (const [ref, expected] of [
            ["msg0001-task_result", "toolu_task_result"],
            ["msg0002-task_r", "toolu_task_resultXXXX"],
        ] as const) {
            const parent = resolver.resolveParent(ref)
            assert.equal(parent.kind, "parent")
            const out = resolver.resolveOutput((parent as any).target)
            assert.deepEqual(
                { kind: out.kind, callID: (out as any).callID },
                { kind: "resolved", callID: expected },
                `${ref} must resolve to the output that minted it, never take a region verdict`,
            )
        }
    })

    it("a zero-match REGION-shaped fragment takes the region verdict; a CallID-shaped one does not", () => {
        const messages = [
            human("u0", 100, "instruction"),
            assistant("m1", 200, [toolPart("call_unrelated0000", "read", "A", "m1")]),
        ]
        const resolver = createToolOutputRefResolver({
            messageIdsByRef: new Map([["msg0001", "m1"]]),
            raw: buildRawMessageIndex(messages as any),
        })
        const kindOf = (ref: string) => {
            const p = resolver.resolveParent(ref)
            assert.equal(p.kind, "parent")
            return resolver.resolveOutput((p as any).target).kind
        }
        assert.equal(kindOf("msg0001-task_result"), "region-ref")
        assert.equal(kindOf("msg0001-abcdef"), "output-not-found")
    })
})

describe("CP-ctx-061 T-3 — the five exact bodies, and the queue is untouched by every refusal", () => {
    const refusal = async (preserve: string[], startId = "msg0000", endId = "msg0002") => {
        const s = scene()
        const before = {
            ops: JSON.stringify(s.state.stagedOps),
            targets: JSON.stringify([...s.state.stagedPrimaryTargets]),
            activity: s.state.managementActivityGeneration,
            plan: s.state.planGeneration,
        }
        const result = await compressWith(s, preserve, startId, endId)
        assert.equal(result.ok, false, `expected refusal for ${preserve.join(",")}`)
        // PRIOR QUEUE STATE SURVIVES — asserted from snapshots, not from narration in the error.
        assert.equal(JSON.stringify(s.state.stagedOps), before.ops, "no operation staged")
        assert.equal(JSON.stringify([...s.state.stagedPrimaryTargets]), before.targets)
        assert.equal(s.state.managementActivityGeneration, before.activity)
        assert.equal(s.state.planGeneration, before.plan)
        return result.error!
    }

    it("invalid selector", async () => {
        assert.equal(
            await refusal(["not-a-canonical-ref"]),
            "preserve ref not-a-canonical-ref: not a valid message ref or synchronous tool-output compound ref",
        )
    })

    it("ordinary zero match", async () => {
        assert.equal(await refusal(["msg0001-zzzzzz"]), "preserve ref msg0001-zzzzzz: no match")
    })

    it("an out-of-range parent names the range; an unknown parent keeps `not found` (CP-ctx-087 C1)", async () => {
        // CP-ctx-061 gave both one body; CP-ctx-087 C1 separates them, because `not found` sent
        // agents looking for a message that exists. The range text is the call's own bounds.
        assert.equal(
            await refusal(["msg0001-skill0"], "msg0002", "msg0002"),
            "preserve ref msg0001-skill0: its message is outside the range msg0002..msg0002",
        )
        assert.equal(
            await refusal(["msg0001"], "msg0002", "msg0002"),
            "preserve ref msg0001: its message is outside the range msg0002..msg0002",
        )
        assert.equal(await refusal(["msg9999-abcdef"]), "preserve ref msg9999-abcdef: not found")
        assert.equal(await refusal(["msg9999"]), "preserve ref msg9999: not found")
    })

    it("no refusal carries the retired prefix, direction, or queue-status text", async () => {
        const bodies = [
            await refusal(["not-a-canonical-ref"]),
            await refusal(["msg0001-zzzzzz"]),
            await refusal(["msg9999-abcdef"]),
        ]
        for (const body of bodies) {
            for (const retired of [
                "Compress failed:",
                "not found in range",
                "No changes applied",
                // CP-ctx-087 C12b's compress-wide suffix is not part of preserve's bodies either.
                "This call staged nothing",
                "Verify the compound ref",
                "Remove it",
                "icm-cmd enumerate",
                "To keep",
            ]) {
                assert.equal(
                    body.includes(retired),
                    false,
                    `"${retired}" must be absent from: ${body}`,
                )
            }
        }
    })

    it("counted ambiguity reports its count", async () => {
        const messages = [
            human("u0", 100, "instruction"),
            assistant("m1", 200, [
                toolPart("call_ambigu111111", "read", "A", "m1"),
                toolPart("call_ambigu222222", "read", "B", "m1"),
            ]),
        ]
        const resolver = createToolOutputRefResolver({
            messageIdsByRef: new Map([["msg0001", "m1"]]),
            raw: buildRawMessageIndex(messages as any),
        })
        const parent = resolver.resolveParent("msg0001-ambigu")
        const out: any = resolver.resolveOutput((parent as any).target)
        assert.equal(out.kind, "output-ambiguous")
        assert.equal(out.candidateCount, 2)
    })
})

// ===========================================================================
// T-4 — CURRENT PARENT VERSUS BODY FORM
// ===========================================================================

describe("CP-ctx-061 T-4 — a parent outside the model's view cannot be preserved", () => {
    it("NEGATIVE: a natively compacted parent rejects with the exact parent body", async () => {
        for (const ref of [SKILL_REF, "msg0001"]) {
            const s = scene()
            // Establish the fixture's own premise: the parent IS in raw history and in range,
            // and ONLY the compaction clock makes it absent from the model's view. Without this
            // the rejection could equally mean "the ref never resolved".
            assert.equal(s.state.messageRefs.byRef.get("msg0001"), "a1")
            s.state.lastCompaction = 250 // a1 was created at 200
            const result = await compressWith(s, [ref])
            assert.equal(result.ok, false, `${ref} must be refused when its parent left the view`)
            // CP-ctx-087 C1: the view cause has its own body.
            assert.equal(
                result.error,
                `preserve ref ${ref}: its message is not available in the current conversation context`,
            )
        }
    })

    it("POSITIVE: the otherwise identical present parent accepts, in both selector forms", async () => {
        for (const ref of [SKILL_REF, "msg0001"]) {
            const s = scene()
            const result = await compressWith(s, [ref])
            assert.equal(result.ok, true, `${ref} must resolve when present: ${result.error}`)
        }
    })

    it("a message ref keeps EVERY output; a compound ref keeps only the one named (DD-U1 Option A)", async () => {
        const byMessage = scene()
        await compressWith(byMessage, ["msg0001"])
        const m: any = byMessage.state.stagedOps[0]
        assert.deepEqual(
            m.outputAuthorityEvidence.messagePreserveIds,
            ["a1"],
            "the message ref records a whole-message preserve",
        )
        assert.deepEqual(m.preserveCallIds, [], "and names no individual output")
        assert.equal(m.manageableToolIds.includes(SIB), false, "no sibling is a compress candidate")

        const byOutput = scene()
        await compressWith(byOutput, [SKILL_REF])
        const o: any = byOutput.state.stagedOps[0]
        assert.deepEqual(o.outputAuthorityEvidence.messagePreserveIds, [])
        assert.deepEqual(o.preserveCallIds, [SKILL])
        // THE CONTRAST THAT MATTERS: the unnamed sibling remains a candidate, so a compound-ref
        // preserve is output-selective and not whole-message retention.
        assert.equal(
            o.manageableToolIds.includes(SIB),
            true,
            "the unnamed sibling remains an ordinary compress candidate",
        )
    })
})

// ===========================================================================
// T-10 — ONE SIBLING DECODE PER REACHED PARENT
// ===========================================================================

describe("CP-ctx-061 T-10 — the operation-local cache decodes each reached parent once", () => {
    /** A behavior-equivalent `toolPairs` that counts full iterations. */
    function countingRaw(messages: any[], parentId: string) {
        const raw: any = buildRawMessageIndex(messages as any)
        const entry = raw.partsByMessageId.get(parentId)
        const real: Set<string> = entry.toolPairs
        const counter = { iterations: 0 }
        const counting: any = {
            [Symbol.iterator]() {
                counter.iterations++
                return real[Symbol.iterator]()
            },
        }
        const clonedParts = new Map(raw.partsByMessageId)
        clonedParts.set(parentId, { ...entry, toolPairs: counting })
        return { raw: { ...raw, partsByMessageId: clonedParts }, counter }
    }

    const messages = () => [
        human("u0", 100, "instruction"),
        assistant("m1", 200, [
            toolPart("call_first000000", "read", "A", "m1"),
            toolPart("call_second00000", "read", "B", "m1"),
        ]),
    ]

    it("three refs in one parent iterate that parent's tool pairs exactly once", () => {
        const { raw, counter } = countingRaw(messages(), "m1")
        const resolver = createToolOutputRefResolver({
            messageIdsByRef: new Map([["msg0001", "m1"]]),
            raw,
        })
        for (const fragment of ["first0", "second", "first0"]) {
            const parent = resolver.resolveParent(`msg0001-${fragment}`)
            resolver.resolveOutput((parent as any).target)
        }
        // A message-ref expansion shares the SAME cache — this is what makes the claim true for a
        // whole promote command rather than only for its compound refs.
        resolver.siblingCallIds("m1")
        assert.equal(counter.iterations, 1, "the decoded sibling list must be reused")
    })

    it("POSITIVE CONTROL: the counter can exceed one, so `1` is a result and not a dead instrument", () => {
        const { raw, counter } = countingRaw(messages(), "m1")
        const first = createToolOutputRefResolver({
            messageIdsByRef: new Map([["msg0001", "m1"]]),
            raw,
        })
        const second = createToolOutputRefResolver({
            messageIdsByRef: new Map([["msg0001", "m1"]]),
            raw,
        })
        first.siblingCallIds("m1")
        second.siblingCallIds("m1")
        assert.equal(counter.iterations, 2, "two OPERATIONS decode twice; the cache is per-operation")
    })

    it("invalid, unknown-parent and out-of-scope refs incur no decode at all", () => {
        const { raw, counter } = countingRaw(messages(), "m1")
        const resolver = createToolOutputRefResolver({
            messageIdsByRef: new Map([["msg0001", "m1"]]),
            raw,
        })
        assert.equal(resolver.resolveParent("not-a-ref").kind, "invalid-ref")
        assert.equal(resolver.resolveParent("msg9999-abcdef").kind, "unknown-message")
        assert.equal(counter.iterations, 0, "a parent never reached is never decoded")
    })
})

// ===========================================================================
// CROSS-CONSUMER — promotion shares the identity code
// ===========================================================================

describe("CP-ctx-061 — promotion resolves the same identities through the same factory", () => {
    /**
     * BOTH canonical witnesses through the REAL promotion consumer (§12.2 item 3).
     *
     * Pass 2 drove only `task_result` here and left `task_r` at the helper — the audit's MUST
     * FIX 3. The two differ in WHY their fragment is region-shaped: `task_result` is the exact
     * stripped form of a CallID that has a longer sibling, while `task_r` is the six-character
     * prefix of a solo CallID. A resolver that read grammar kind first would refuse both.
     */
    const PROMOTION_WITNESSES = [
        {
            label: "task_result (collision pair)",
            fragment: "task_result",
            parent: ["toolu_task_result", "toolu_task_resultX"],
            grants: "toolu_task_result",
            denies: "toolu_task_resultX",
        },
        {
            label: "task_r (solo long CallID)",
            fragment: "task_r",
            parent: ["toolu_task_resultXXXX"],
            grants: "toolu_task_resultXXXX",
            denies: null,
        },
    ] as const

    for (const witness of PROMOTION_WITNESSES) {
        it(`promotes ${witness.label} — a region-SHAPED ref naming a real synchronous output`, async () => {
            const messages = [
                human("u0", 100, "instruction"),
                assistant(
                    "m1",
                    200,
                    witness.parent.map((c) => toolPart(c, "skill", c, "m1")),
                ),
                human("u1", 300, "current"),
            ]
            const state = stateFor(messages)
            for (const callID of witness.parent) {
                state.toolParameters.set(callID, {
                    tool: "skill",
                    parameters: { filePath: `${callID}.txt` },
                    step: 0,
                    tokenCount: 500,
                })
                state.toolIdList.push(callID)
            }
            assignMessageRefs(state, messages as any)

            // FIXTURE GUARDS: the mint issues this fragment for this parent, and grammar reads
            // it as a region tag — the boundary the resolver must not dispatch on.
            assert.equal(
                mintCallIdFragment(witness.parent[0], [...witness.parent]),
                witness.fragment,
            )
            assert.equal(compoundRefFragmentKind(`msg0001-${witness.fragment}`), "region")

            const result: any = await handlePromote({
                client: makeClient(messages),
                state,
                config: makeConfig(),
                logger: noopLogger,
                sessionId: SES,
                messages: messages as any,
                args: [`msg0001-${witness.fragment}`],
            } as any)

            const text =
                typeof result === "string" ? result : (result?.text ?? JSON.stringify(result))
            assert.match(
                text,
                /Promoted for management/,
                `a region-shaped ref naming a real output must promote, got: ${text}`,
            )
            assert.equal(
                state.promotedCallIds.has(witness.grants),
                true,
                "the grant must land on the output that minted the fragment",
            )
            if (witness.denies) {
                assert.equal(
                    state.promotedCallIds.has(witness.denies),
                    false,
                    "and not on its longer sibling",
                )
            }
        })
    }

})

import { describe, it, before } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, readdirSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

// ================================================================
// CP-036 — REAL-CALLER reset integration.
//
// The §13.5 fidelity audit's central finding (F-02) is that CP-036's load-bearing behaviour was
// represented by pure-helper tests and source scans: no fixture ran a reset through
// `applyQueueOnOverflowPreflight` or `createExecuteTool`. A helper fixture cannot discriminate
// between the two apply paths — which is exactly how U-4's two-path arithmetic claim survived
// review (design audit F-2). This file drives the real callers.
// ================================================================

let createSessionState: any
let stageOperation: any
let applyQueueOnOverflowPreflight: any
let applyOverflowProtection: any
let insertManagementContext: any
let buildOverflowDirectiveText: any
let wrapManageableItems: any

before(async () => {
    ;({ createSessionState } = await import("../lib/state/state.js"))
    ;({ stageOperation } = await import("../lib/state/staged-queue.js"))
    ;({ applyQueueOnOverflowPreflight } = await import("../lib/hooks.js"))
    ;({ applyOverflowProtection, buildOverflowDirectiveText } = await import(
        "../lib/messages/overflow-protection.js"
    ))
    ;({ insertManagementContext, wrapManageableItems } = await import(
        "../lib/messages/inject.js"
    ))
})

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
}

function makeConfig(): any {
    return {
        compactionAuto: false,
        contextAwareness: {
            enabled: true,
            mode: "optimize",
            thresholds: { advisory: 0, managementPhase: 90, critical: 94 },
            accumulationInterval: { cyclic: 0, optimize: 150_000 },
            assessmentStepLimit: 6,
            hardFloor: { enabled: true, retentionPct: 0.5 },
            promotion: { enabled: true },
            reset: { enabled: true, cyclicTriggerCount: 4 },
            sunsetSteps: 6,
            stepProtection: 0,
            modeAutoThreshold: 300_000,
            modelModes: {},
            agentModes: {},
            disabledAgents: [],
            // The FULL production shape. An `{ enabled: true }` stub leaves `triggerThreshold`
            // null, and `projected <= null` coerces to `projected <= 0` — false — so the
            // projection silently falls through to the withholding path, which calls
            // `enterOverflowPhase` and RE-OPENS the phase. That makes the licence claim true
            // again and the F-1 chain unreachable: the fixture would have "passed" by never
            // reaching the state it exists to test.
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
            settings: { protectedTools: ["task", "write"] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: ["task"] },
            prune: { permission: "allow" },
        },
        protectedFilePatterns: [],
        protectedUserMessages: true,
        hostPermissions: { agentToolPermissions: new Map() },
    }
}

function messages(): any[] {
    return [
        {
            info: { id: "u1", sessionID: "ses_ri", role: "user", time: { created: 100 } },
            parts: [{ type: "text", text: "go", id: "u1p", messageID: "u1", sessionID: "ses_ri" }],
        },
        {
            info: {
                id: "a1",
                sessionID: "ses_ri",
                role: "assistant",
                time: { created: 200 },
                tokens: { input: 900, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
            },
            parts: [{ type: "step-finish", id: "sf1", messageID: "a1", sessionID: "ses_ri" }],
        },
    ]
}

function collectInjectedText(msgs: any[]): string {
    let out = ""
    for (const m of msgs) {
        for (const p of m.parts || []) {
            if (typeof p.text === "string") out += "\n" + p.text
            if (p.state && typeof p.state.output === "string") out += "\n" + p.state.output
        }
    }
    return out
}

/**
 * A session whose projection sits ABOVE the overflow trigger — which is the only condition
 * under which `applyQueueOnOverflowPreflight` auto-applies at all (`hooks.ts:296` returns null
 * on `projected <= triggerThreshold`) — while sitting well BELOW the *management* threshold in
 * the usable-capacity denominator, so a successful nonempty apply completes an active reset
 * (§6.1). The two denominators are different, which is what makes this state constructible.
 */
function seededWithQueue(reset: boolean): any {
    const state = createSessionState()
    state.sessionId = "ses_ri"
    state.agentName = "test-agent"
    state.modelContextLimit = 250_000 // effective boundary ⇒ trigger ≈ 244,000
    state.contextAwareness.usableCapacity = 400_000
    state.contextAwareness.lastTokenCount = 246_000 // over trigger; 61.5% of usable — under 90
    state.contextAwareness.activated = true
    state.contextAwareness.managementPhaseActive = true
    state.resolvedMode = "optimize"
    state.phaseReason = reset ? "in-session-reset" : "capacity-threshold"
    state.resetActive = reset
    state.allPromoted = reset
    stageOperation(state, {
        tool: "prune",
        callIDs: ["c1"],
        plannedDelta: 400,
        origins: new Map(),
    } as any)
    return state
}

const LICENSED = "Management tools are licensed and the eligible items are shown."
const CLOSED =
    "The reset completed and this management phase closed; ordinary management authority resumes from the transformed context."

// ================================================================
// F-1 — a site-(a) overflow completion must not claim licensure
// ================================================================

describe("CP-036 site-(a) overflow completion — REAL caller (C-04, first half of F-1's chain)", () => {
    it("a reset queue applied by the preflight completes the reset and CLOSES the phase", () => {
        const state = seededWithQueue(true)
        const applied = applyQueueOnOverflowPreflight(state, makeConfig(), noopLogger, messages())

        assert.ok(applied, "precondition: the projection was over trigger, so the queue applied")
        assert.equal(applied.opCount, 1)
        assert.equal(state.resetCount, 1, "site (a) recorded the completion")
        assert.equal(state.resetActive, false)
        assert.equal(state.allPromoted, false)
        assert.equal(
            state.contextAwareness.managementPhaseActive,
            false,
            "completion closes the phase INSIDE the preflight — the state F-1 turns on",
        )
        assert.equal(
            state.overflowQueueAppliedThisStep?.completedReset,
            true,
            "§6.4: the marker survived completion because it is assigned after it",
        )
    })

    it("CONTROL: the same apply without a reset leaves the phase open and records no completion", () => {
        // `resetActive` is the only difference. Without it nothing closes the phase, which is
        // why this state could not arise before CP-036.
        const state = seededWithQueue(false)
        const applied = applyQueueOnOverflowPreflight(state, makeConfig(), noopLogger, messages())

        assert.ok(applied, "the queue still applies")
        assert.equal(state.resetCount, 0)
        assert.equal(state.contextAwareness.managementPhaseActive, true)
        assert.equal(state.overflowQueueAppliedThisStep?.completedReset, false)
    })
})

describe("CP-036 F-1 — the directive must not claim licensure against a closed phase", () => {
    // The second half of F-1's chain, driven at the surface the fix changes. The state fed in
    // here is exactly the state the real preflight produces above: phase closed, marker present
    // with `completedReset: true`.
    const directiveFor = (phaseActive: boolean, completedReset: boolean): string => {
        const state = createSessionState()
        state.sessionId = "ses_ri"
        state.modelContextLimit = 250_000
        state.contextAwareness.managementPhaseActive = phaseActive
        state.overflowQueueAppliedThisStep = { opCount: 1, totalDelta: 400, completedReset }
        state.lastOverflowProjection = { headroomAfter: 5_000 } as any
        return buildOverflowDirectiveText(state, makeConfig())
    }

    it("does NOT claim tools are licensed when the phase is closed", () => {
        assert.ok(
            !directiveFor(false, true).includes(LICENSED),
            "F-1: ICM must not tell the agent tools are licensed when a call would throw",
        )
    })

    it("says instead what is true — the reset completed, ordinary authority resumes", () => {
        // Remedy (c): the closing line is made conditional, not deleted. Suppressing it would
        // discard the completion disclosure, which is the marker's whole purpose.
        assert.ok(directiveFor(false, true).includes(CLOSED))
    })

    it("does not invite a management call that would hard-fail", () => {
        // The finding names BOTH false claims. Repairing only the closing line would leave the
        // directive still saying "Recover capacity ... with extract-distill, compress, or
        // prune" against a phase where every such call throws.
        const text = directiveFor(false, true)
        assert.ok(
            !text.includes("Recover capacity if possible with extract-distill, compress, or prune"),
            "no invitation to call a management tool while the phase is closed",
        )
        assert.ok(text.includes("no management phase is open"), "and the agent is told why")
    })

    it("CONTROL: with the phase OPEN the licence claim is correct and still renders", () => {
        // Without this the three negatives could all pass because the directive changed shape
        // or stopped rendering. `managementPhaseActive` is the only variable.
        const text = directiveFor(true, true)
        assert.ok(text.includes(LICENSED), "the licence claim renders when it is true")
        assert.ok(!text.includes(CLOSED), "and the closed-phase line does not")
    })

    it("CONTROL: the directive renders at all, and carries §7.4's reset disclosure", () => {
        // Discriminates "absent because fixed" from "absent because nothing rendered".
        const text = directiveFor(false, true)
        assert.ok(text.includes("OVERFLOW-THRESHOLD"), "the directive rendered")
        assert.ok(
            text.includes("The staged reset queue applied and reset elevation closed"),
            "and it carries §7.4's reset-completion disclosure",
        )
    })
})

/**
 * NOT YET RUNTIME-VERIFIED — the LINKAGE between the two describes above.
 *
 * Both ends of F-1's chain are now real: the preflight genuinely closes the phase (first
 * describe, real caller), and a closed phase genuinely yields a non-licensing directive (second
 * describe, real builder). What no fixture yet proves is the step between them — that
 * `applyOverflowProtection` LEAVES the phase closed on the queue-relieved path rather than
 * re-opening it via `enterOverflowPhase`.
 *
 * Why it is not trivial, established by probe rather than assumed. The preflight auto-applies
 * ONLY while `projected > triggerThreshold` (`hooks.ts:296`), and the under-trigger branch that
 * records an event WITHOUT re-opening a phase (`overflow-protection.ts:470-498`) requires the
 * RE-projection to have fallen under that same threshold. So the fixture must cross the
 * threshold downward through the apply. The count correction on this path is
 * `max(0, base − preAnchorDelta)`, and a probe of this exact setup produced
 * `preAnchorDelta = 0` with `totalDelta = 400` — with no armed baseline every removal
 * classifies as post-anchor, so the projection does not move and the withholding path
 * re-opens the phase.
 *
 * What the missing fixture therefore needs: an ARMED post-management baseline whose anchor sits
 * after a real removable tool output, `lastTokenCount` just above `triggerThreshold`, and a
 * staged prune over that pre-anchor output large enough to drop the re-projection by more than
 * `safetyMargin + operationalRoom`. Until that lands, F-1's linkage rests on the design audit's
 * source trace (which closed its one open premise at `inject.ts:770`), not on runtime evidence.
 */

// ================================================================
// §7.2 / T-01 — `wrapManageableItems`, exercised DIRECTLY
// ================================================================

describe("CP-036 §7.2 — the E.12b manageable-list header", () => {
    // The fidelity audit's changed-export sweep found this was the one changed callable export
    // with zero direct test calls, and its new exact header had no literal assertion anywhere.
    // `insertManagementContext` invokes it indirectly, so it EXECUTES — but execution is not
    // assertion, and silence is not evidence.
    const RESET_HEADER =
        "Manageable outputs — in-session reset: tool-name and step protection lifted, retention floor suspended; all other eligibility rules unchanged."
    const ORDINARY_HEADER =
        "Manageable outputs — extract-distill or prune by ref; compress targets message ranges (by icm-id), not listed here."

    it("renders the §7.2 reset header BYTE-EXACT during an in-session reset", () => {
        const out = wrapManageableItems("<items/>", true, "in-session-reset")
        assert.ok(out.includes(RESET_HEADER), "the §7.2 header must render byte-exact")
    })

    it("CONTROL: an ordinary management phase gets the ordinary header, not the reset one", () => {
        // Proves the reset header is selected BY `phaseReason` rather than emitted whenever a
        // list is built — without this, the assertion above could pass on a header that always
        // claims a reset.
        const out = wrapManageableItems("<items/>", true, "capacity-threshold")
        assert.ok(out.includes(ORDINARY_HEADER), "ordinary management keeps its own label")
        assert.ok(!out.includes(RESET_HEADER), "and must not claim a reset")
    })

    it("CONTROL: outside a management cycle neither management header renders", () => {
        const out = wrapManageableItems("<items/>", false, "in-session-reset")
        assert.ok(!out.includes(RESET_HEADER))
        assert.ok(!out.includes(ORDINARY_HEADER))
    })

    it("§7.6 — the reset header makes none of the forbidden claims", () => {
        // The header this replaced said "all context eligible, hard floor suspended", which
        // overclaimed reset's reach (R-7/R-8). Guarded here so it cannot return.
        const out = wrapManageableItems("<items/>", true, "in-session-reset")
        assert.ok(!out.includes("all context eligible"))
        assert.ok(!out.includes("hard floor suspended"))
        assert.ok(!out.includes("bypasses all protection"))
    })
})

// ================================================================
// T-01 remainder — every static E.13 message, byte-exact
// ================================================================

describe("CP-036 §7.3 — the E.13 rejection messages are byte-exact", () => {
    // §14.1 makes any §7 string that is not byte-exact a merge blocker, and the fidelity audit
    // found E.13's variants unpinned. Asserted against SOURCE rather than through the handler
    // so every branch is covered without constructing eight rejection states.
    const RESET_TS = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "..",
        "lib",
        "commands",
        "reset.ts",
    )
    const source = () => readFileSync(RESET_TS, "utf8")

    // One per ineligibility code. `queue-not-empty` is absent by design: it is built
    // dynamically because it carries the op count and, when the plan is valid, the delta.
    const E13 = [
        "In-session reset is disabled in the current configuration.",
        "icm-cmd reset unavailable: context awareness is disabled, so reset's phase machinery is unavailable.",
        "icm-cmd reset unavailable: ICM has not activated in this session. Reset does not self-activate.",
        "icm-cmd reset unavailable: no capacity-conditioned management has applied yet in this session.",
        "icm-cmd reset unavailable: reset already active.",
        "icm-cmd reset unavailable: a phase transition is pending. Let it close before retrying.",
        "icm-cmd reset unavailable: no management tool plus execute-management path is usable under the effective config and permissions.",
    ]

    it("every static E.13 message renders byte-exact", () => {
        const text = source()
        const missing = E13.filter((m) => !text.includes(m))
        assert.deepEqual(missing, [], "E.13 messages must match the §7.3 contract exactly")
    })

    it("CONTROL: a near-miss is rejected, so the check is not matching loosely", () => {
        // Same instrument, a string confusable with a real one. Without this, a substring-happy
        // assertion could pass on prose that merely resembles the contract.
        assert.ok(
            !source().includes("icm-cmd reset unavailable: reset already active"  + " now."),
            "the instrument must discriminate, not merely find similar text",
        )
    })

    it("§7.6 — no E.13 message claims a plateau or promises SAMS retrieval", () => {
        const text = source()
        for (const m of E13) {
            assert.ok(!m.includes("plateau"), `${m} must not attribute a plateau`)
            assert.ok(!m.includes("SAMS"), `${m} must not promise retrieval`)
        }
        assert.ok(text.length > 0, "control: the source was actually read")
    })
})

// ================================================================
// T-03 — §7.6 forbidden-claim sweep, as a STANDING test
// ================================================================

describe("CP-036 §7.6 — no forbidden claim survives anywhere in lib/", () => {
    // CP-036 Rev 3.5 (change 16) now requires this as a standing test rather than a one-time
    // grep. A grep establishes only that the corpus was clean at one moment; it cannot prevent
    // reintroduction, and §14.1 makes a forbidden claim merge-blocking.
    const LIB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "lib")

    const walk = (dir: string): string[] => {
        const out: string[] = []
        for (const entry of readdirSync(dir)) {
            const p = path.join(dir, entry)
            if (statSync(p).isDirectory()) out.push(...walk(p))
            // `.generated.ts` INCLUDED on purpose: the generated prompt is where a stale claim
            // actually reaches the agent.
            else if (p.endsWith(".ts") || p.endsWith(".md")) out.push(p)
        }
        return out
    }

    // §7.6's claim list. `optimization-plateau` is deliberately NOT swept as a bare term:
    // §7.6 forbids claiming that evidence or E.12 PROVES a plateau, not the concept's
    // existence, and `system.md` uses it as ICM's general optimization concept. It is scoped
    // to the reset surfaces below instead — a blanket sweep would damage the system prompt.
    const FORBIDDEN = [
        "all content eligible",
        "all context eligible",
        "bypasses all protection",
        "indexed in SAMS",
        "remains indexed",
        "SAMS for retrieval",
        "20-40%",
        "empty summary",
        "majority of context",
        "multiple optimization cycles",
        "hard floor suspended",
    ]

    // SELF-CORRECTING RECORDS: prose that quotes a forbidden claim in order to retire it. This
    // CP deliberately creates that class, so the sweep must tolerate it — by FILE, with an
    // exhaustiveness check below so a stale entry cannot silently widen the allowance.
    const ALLOWED_FILES = [
        "state/types.ts", // `allPromoted`: "This said ... until CP-036. That was false (R-7)"
        "messages/inject.ts", // the E.12 replacement note and the §4 evidence-removal note
        "commands/reset.ts", // the comment listing what the E.13 message must NOT say
    ]
    const rel = (p: string) => path.relative(LIB, p).split(path.sep).join("/")

    const sweep = () => {
        const violations: string[] = []
        const allowedHits = new Set<string>()
        for (const file of walk(LIB)) {
            const text = readFileSync(file, "utf8")
            for (const claim of FORBIDDEN) {
                if (!text.includes(claim)) continue
                const r = rel(file)
                if (ALLOWED_FILES.includes(r)) allowedHits.add(r)
                else violations.push(`${r}: ${claim}`)
            }
        }
        return { violations, allowedHits }
    }

    it("no unallowlisted forbidden claim exists in lib/", () => {
        const { violations } = sweep()
        assert.deepEqual(violations, [], "forbidden claims must not reappear")
    })

    it("CONTROL: the scanner actually reads and matches — it finds the retained records", () => {
        // A clean result is meaningless if the walk found nothing or the reader failed. This
        // proves the instrument discriminates: it DOES find the claims that legitimately remain.
        const { allowedHits } = sweep()
        assert.ok(allowedHits.size > 0, "the sweep must find the self-correcting records")
    })

    it("the allowlist has no stale entries — every allowed file still carries a record", () => {
        // Prevents the allowance widening silently: if a self-correcting record is removed or
        // reworded, its file must leave the allowlist rather than sit there covering future
        // violations in the same file.
        const { allowedHits } = sweep()
        assert.deepEqual(
            [...allowedHits].sort(),
            [...ALLOWED_FILES].sort(),
            "every allowlisted file must still contain a quoted-and-retired claim",
        )
    })

    it("the reset prompt surfaces claim no plateau", () => {
        // The scoped half of §7.6's plateau rule, where it genuinely applies.
        for (const f of ["prompts/reset.md", "prompts/_codegen/reset.generated.ts"]) {
            const text = readFileSync(path.join(LIB, f), "utf8")
            assert.ok(
                !text.includes("optimization-plateau"),
                `${f} must not attribute a plateau`,
            )
        }
    })
})


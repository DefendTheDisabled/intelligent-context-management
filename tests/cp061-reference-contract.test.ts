/**
 * CP-ctx-061 T-9 — the operator/reference contract, pinned.
 *
 * WHY THIS FILE EXISTS. CP-ctx-061 changed source AND the documents an operator or a future agent
 * reasons from: grounding §3.1/§4.2, SPEC §5.5/E.11/P2 and its changelog, two drift items, README
 * protection prose, three schema descriptions, and three source rationale comments. Only the
 * source-side strings had any test. A deletion-only regression in the grounding or drift file —
 * or a resync that dropped half a correction — would have been invisible.
 *
 * EVERY PIN IS A PAIR. T-9 requires the PROPOSED text present *and* the CURRENT phrase absent,
 * because either alone is satisfiable by the wrong edit: a positive alone passes if the old text
 * is still sitting beside the new one, and an absence alone passes if the passage was simply
 * deleted. The pair is what distinguishes "corrected" from "appended to" and from "removed".
 *
 * REACHING THE OUTER REPO. The SPEC, changelog, grounding and drift file live in the PROJECT repo,
 * one level above the ICM package. This package is checked out as a linked worktree, so its `.git`
 * is a FILE holding a `gitdir:` pointer rather than a directory. The locator below walks that
 * pointer back to the main checkout, exactly as `tests/reset-integration.test.ts:1324-1344` does
 * for Appendix H.
 *
 * That locator is REPLICATED here rather than factored into a shared helper, deliberately: making
 * it shared would mean editing `reset-integration.test.ts`, whose entire value is being an
 * untouched standing guard, and the two copies pin different documents. The cost is one small
 * duplicated function; the alternative is disturbing a guard to save it.
 *
 * If the outer repo is genuinely unreachable (a source checkout without the project tree), the
 * outer-document pins SKIP with a reported reason rather than failing — an unreachable file is not
 * evidence of a bad edit. The in-package pins never skip.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, statSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"
import { createTestSessionState as createRawSessionState } from "./ordinary-epoch-fixture.js"
import { createCompressTool } from "./kernel-tool-context.js"
import { defaultConfig, deepCloneConfig } from "../lib/config.js"

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

/** The project tree sits beside the ICM repo; for a linked worktree it is behind a `.git` FILE. */
function outerFile(...segments: string[]): string | null {
    let main = REPO
    try {
        const dotGit = path.join(REPO, ".git")
        if (statSync(dotGit).isFile()) {
            const m = readFileSync(dotGit, "utf8").match(/gitdir:\s*(.+)/)
            if (m) main = path.resolve(m[1].trim(), "..", "..", "..")
        }
    } catch {
        /* not a git checkout — reported by the caller as a skip */
    }
    const p = path.resolve(main, "..", ...segments)
    try {
        return statSync(p).isFile() ? p : null
    } catch {
        return null
    }
}

/**
 * Line endings are NORMALIZED before matching. These files are committed with CRLF on this
 * checkout (Git converts on write), so a multi-line pin written with `\n` cannot match the bytes
 * on disk — it would fail for the checkout's line-ending style rather than for a bad edit, which
 * is precisely the wrong thing to report. `reset-integration.test.ts` handles the same hazard with
 * `split(/\r?\n/)`; this is that normalization in substring form.
 */
const normalize = (s: string): string => s.replace(/\r\n/g, "\n")

const readOuter = (...segments: string[]): string | null => {
    const p = outerFile(...segments)
    return p === null ? null : normalize(readFileSync(p, "utf8"))
}

const readPackage = (...segments: string[]): string =>
    normalize(readFileSync(path.join(REPO, ...segments), "utf8"))

/** PROPOSED present AND CURRENT absent — see the header on why either alone is insufficient. */
function pinPair(
    body: string,
    label: string,
    present: readonly string[],
    absent: readonly string[],
): void {
    for (const s of present) {
        assert.ok(body.includes(s), `${label}: corrected text MISSING → ${JSON.stringify(s)}`)
    }
    for (const s of absent) {
        assert.equal(
            body.includes(s),
            false,
            `${label}: retired text still present → ${JSON.stringify(s)}`,
        )
    }
}

// ===========================================================================
// In-package surfaces — always reachable, never skipped
// ===========================================================================

describe("CP-ctx-061 T-9 — in-package source and operator text", () => {
    it("BLOCK 4 — inject.ts map-construction rationale no longer names compress as a consumer", () => {
        pinPair(
            readPackage("lib", "messages", "inject.ts"),
            "inject.ts",
            [
                "=== BODY ADDRESS-MAP CONSTRUCTION ===",
                "Compress resolves `preserve` identities from its fresh range evidence instead",
            ],
            [
                "ADDRESS-MAP CONSTRUCTION, RE-HOMED",
                "while\n    //     `compress.ts:247` resolves a compound-ref `preserve`",
            ],
        )
    })

    it("BLOCK 17 — queue-result.ts region note drops the map rationale", () => {
        pinPair(
            readPackage("lib", "tools", "queue-result.ts"),
            "queue-result.ts",
            [
                "A callback region remains below compress's message selection scale",
                "Synchronous tool-output compound refs resolve separately from",
            ],
            ["`manageableIdMap`, which is callID-valued, so `msg0042-task_result` throws"],
        )
    })

    it("BLOCK 18 — staged-queue.ts retained-parent rationale drops the whole-message claim", () => {
        pinPair(
            readPackage("lib", "state", "staged-queue.ts"),
            "staged-queue.ts",
            [
                "keeps its PARENT from being removed",
                "without implying that every sibling output survives",
            ],
            [
                "keeps its PARENT alive, so that parent is RETAINED rather than",
                "because\n    // the preserve keeps the whole containing message.",
            ],
        )
    })

    it("BLOCKS 10-13 - the protection reference distinguishes the two populations", () => {
        // The protection reference moved from the README to docs/configuration.md at the
        // publication cut; prose there is rewrapped freely, so compare with whitespace collapsed.
        // The corrected text must be in that reference, and the retired text in no public document.
        const flat = (text: string): string => text.replace(/\s+/g, " ")
        const retired = [
            "extract-distill, prune, and the manageable-outputs list",
            "compress anchoring: a range containing a protected output of such a tool keeps that output's whole containing message beside the summary",
            "can keep a message whole regardless of any one promotion.",
            "compress (a matching output anchors its whole containing message)",
        ]
        pinPair(
            flat(readPackage("docs", "configuration.md")),
            "docs/configuration.md",
            [
                "| `tools.settings.protectedTools` | extract-distill and prune of synchronous tool outputs and asynchronous Task callback regions",
                "a protected synchronous output remains with its containing message's reasoning and assistant text",
                "can independently keep a message from being folded regardless of any one promotion",
                "A matching synchronous output is held from every deliberate management operation",
            ],
            retired,
        )
        for (const name of ["README.md", "INSTALL.md", ...["acf-opencode.md", "commands.md", "models.md", "modes.md", "tools.md"].map((file) => `docs/${file}`)]) {
            pinPair(flat(readPackage(...name.split("/"))), name, [], retired)
        }
    })

    it("BLOCKS 7-9 — all three schema anchor descriptions, not only the filed one", () => {
        pinPair(
            readPackage("icm.schema.json"),
            "icm.schema.json",
            [
                "a held synchronous output remains with its containing message's reasoning and assistant text",
                "compress (it remains with its containing message's reasoning and assistant text; other outputs in that message remain governed independently)",
                "a synchronous output remains with its containing message's reasoning and assistant text, while other outputs in that message remain compress candidates",
            ],
            [
                "compress (a held output anchors its whole containing message)",
                "compress (a matching output anchors its whole containing message)",
                "a compress range containing one keeps that output's whole containing message beside the summary",
                "Governs synchronous tool outputs and asynchronous Task callbacks alike",
            ],
        )
    })

    it("BLOCK 19 — the reset prompt states both selector forms", () => {
        pinPair(
            readPackage("lib", "prompts", "reset.md"),
            "reset.md",
            [
                "keeps every part of a current message by its message ref",
                "while eligible sibling outputs remain\n  compress candidates",
            ],
            ["names a tool output, and its containing message is kept alongside the summary"],
        )
    })
})

// ===========================================================================
// Outer-repo documents — skip with a reason if the project tree is unreachable
// ===========================================================================

describe("CP-ctx-061 T-9 — grounding, drift, SPEC and changelog", () => {
    it("BLOCKS 5-6 — grounding states identity-only resolution and as-built map independence", (t) => {
        const body = readOuter("Artifacts_Agents", "research", "icm-consolidated-grounding.md")
        if (body === null) return t.skip("outer project tree not reachable from this checkout")
        pinPair(
            body,
            "grounding",
            [
                "a current synchronous output resolves by\n  compound ref independently of body-tool admission",
                "independent of both body maps: it resolves message ranges; applies C, user-message protection, and",
                "requires every preserved parent to remain in the\nactive conversation view",
            ],
            [
                "plus agent-directed `preserve` (a synchronous output by compound ref; a Task",
                "deliberately outside both body maps: it resolves message ranges and applies C, user-message",
            ],
        )
    })

    it("BLOCK 15 — both CP-owned drift items are gone, and the unrelated items remain", (t) => {
        const body = readOuter("Artifacts_Agents", "research", "icm-reference-drift.md")
        if (body === null) return t.skip("outer project tree not reachable from this checkout")
        assert.equal(
            body.includes("README anchoring claims still read as whole-message retention"),
            false,
            "the README/schema anchoring drift item must be removed",
        )
        assert.equal(
            body.includes("says compress is outside both body maps"),
            false,
            "the grounding §4.2 drift item must be removed",
        )
        // POSITIVE CONTROL: the file was read and still holds its OTHER items — without this a
        // truncated or emptied drift file would satisfy both absences for the wrong reason.
        assert.ok(
            body.includes("### CP-042 phase-lifecycle integration"),
            "unrelated drift items must survive; an emptied file is not a correction",
        )
        assert.ok(body.includes("Partner-Opus"), "the removal is recorded in the provenance")
    })

    it("BLOCK 14 - SPEC E.11 carries all seven exact bodies (CP-ctx-087 C1) and drops the single false verdict", (t) => {
        const body = readOuter("Artifacts_Agents", "SPEC-icm-v2-mode-optimize.md")
        if (body === null) return t.skip("outer project tree not reachable from this checkout")
        pinPair(
            body,
            "SPEC E.11",
            [
                "preserve ref ${ref}: not a valid message ref or synchronous tool-output compound ref",
                "preserve ref ${ref}: not found",
                // CP-ctx-087 C1: the view and range causes have their own bodies.
                "preserve ref ${ref}: its message is not available in the current conversation context",
                "preserve ref ${ref}: its message is outside the range ${rangeText}",
                "preserve ref ${ref}: no match",
                "preserve ref ${ref}: ambiguous, ${candidateCount} candidates",
                "preserve ref ${ref}: region refs not accepted",
            ],
            [
                "Compress failed: preserve ref msg0008-3kL9mP not found in range. No changes applied.",
                "Verify the compound ref exists within the specified range boundaries.",
            ],
        )
    })

    it("BLOCKS 20-21 — SPEC §5.5 and the P2 row describe identity-domain resolution", (t) => {
        const body = readOuter("Artifacts_Agents", "SPEC-icm-v2-mode-optimize.md")
        if (body === null) return t.skip("outer project tree not reachable from this checkout")
        // SPEC v1.17-draft mirrors CP-ctx-062's D05 `preserve` describe, which keeps CP-ctx-061's
        // current-conversation requirement; CP-ctx-061's own wording must not return beside it.
        pinPair(
            body,
            "SPEC §5.5/P2",
            [
                "Refs within the range to retain; each must resolve to a message still in the conversation.",
                "concrete CallID lookup over the fresh raw siblings runs before grammar-kind fallback",
                "Three independent decisions apply:",
                "message refs and synchronous compound refs resolve from fresh parent identity independently of body admission",
            ],
            [
                "Refs within the selected range to keep beside the summary.",
                "A non-message ref supplied to `preserve` is resolved through `manageableIdMap`",
                "Three preservation layers evaluated per tool part:",
                "Promotion override — removes from both (promoted items are included in synthesis)",
                "`preserve` refs resolved to callIDs and added to protectedToolIds",
            ],
        )
    })

    it("the paired changelog records v1.16-draft and the Appendix H correction", (t) => {
        const body = readOuter("Artifacts_Agents", "SPEC-icm-v2-mode-optimize_CHANGELOG.md")
        if (body === null) return t.skip("outer project tree not reachable from this checkout")
        assert.ok(body.includes("## v1.16-draft - 2026-09-14"), "the version entry exists")
        assert.ok(
            body.includes("Appendix H resynced"),
            "and it records the Appendix H resync rather than the retired 'untouched' claim",
        )
        assert.equal(
            body.includes("**Appendix H is untouched**"),
            false,
            "the false claim must not survive",
        )
    })
})

// ===========================================================================
// T-9's behavioural half — each population predicts its OWN retention unit
// ===========================================================================

describe("CP-ctx-061 T-9 — the operator text matches what each population actually does", () => {
    const SES = "ses_cp061_refcontract"
    const noopLogger: any = {
        info() {}, debug() {}, warn() {}, error() {},
        forSession() { return noopLogger },
    }
    const text = (id: string, mid: string, t: string): any =>
        ({ type: "text", text: t, id, messageID: mid, sessionID: SES })
    const tool = (callID: string, name: string, mid: string): any => ({
        type: "tool", id: `p-${callID}`, callID, tool: name, messageID: mid, sessionID: SES,
        state: { status: "completed", input: {}, output: `${callID} BODY `.repeat(30) },
    })

    /**
     * msg0000 user · msg0001 SYNCHRONOUS multi-output assistant · msg0002 ASYNC synthetic
     * user-role Task callback · msg0003 removable assistant · msg0004 authoring · msg0005 current
     */
    function scene() {
        const messages: any[] = [
            { info: { id: "u0", sessionID: SES, role: "user", time: { created: 100 }, agent: "build", model: { providerID: "anthropic", modelID: "claude-opus-5" } },
              parts: [text("u0p", "u0", "EARLIER ".repeat(40))] },
            { info: { id: "a1", sessionID: SES, role: "assistant", time: { created: 200 } },
              parts: [text("a1t", "a1", "REPLY ".repeat(40)), tool("call_syncaa000000", "read", "a1"), tool("call_syncbb000000", "read", "a1"), { type: "step-finish", id: "sf1", messageID: "a1", sessionID: SES }] },
            { info: { id: "cb", sessionID: SES, role: "user", time: { created: 300 } },
              parts: [text("cbp", "cb", "<task id=\"ses_child\" state=\"completed\">\n<task_result>\nCALLBACK RESULT " + "x ".repeat(60) + "\n</task_result>\n</task>")] },
            { info: { id: "a2", sessionID: SES, role: "assistant", time: { created: 400 } },
              parts: [text("a2t", "a2", "SECOND ".repeat(40)), tool("call_gone00000000", "read", "a2"), { type: "step-finish", id: "sf2", messageID: "a2", sessionID: SES }] },
            { info: { id: "a3", sessionID: SES, role: "assistant", time: { created: 500 } },
              parts: [tool("c-cmp", "compress", "a3"), { type: "step-finish", id: "sf3", messageID: "a3", sessionID: SES }] },
            { info: { id: "u1", sessionID: SES, role: "user", time: { created: 600 }, agent: "build", model: { providerID: "anthropic", modelID: "claude-opus-5" } },
              parts: [text("u1p", "u1", "LIVE ".repeat(40))] },
        ]
        const state: any = createRawSessionState()
        state.sessionId = SES
        state.agentName = "test-agent"
        state.contextAwareness.activated = true
        state.contextAwareness.managementPhaseActive = true
        state.contextAwareness.lastTokenCount = 200_000
        state.contextAwareness.usableCapacity = 218_000
        state.modelContextLimit = 250_000
        state.resolvedMode = "optimize"
        messages.forEach((m, i) => {
            const ref = `msg${String(i).padStart(4, "0")}`
            state.messageRefs.byRef.set(ref, m.info.id)
            state.messageRefs.byRawId.set(m.info.id, ref)
        })
        const config: any = deepCloneConfig(defaultConfig)
        config.contextAwareness.mode = "optimize"
        config.contextAwareness.stepProtection = 0
        config.compactionAuto = false
        return { messages, state, config }
    }

    const stage = async (s: ReturnType<typeof scene>, preserve: string[]) => {
        const t = createCompressTool({
            client: { session: { messages: async () => ({ data: s.messages }), prompt: async () => {} }, tui: { showToast: async () => {} } },
            config: s.config, workingDirectory: "", logger: noopLogger, getState: () => s.state,
        } as any) as any
        await t.execute(
            { topic: "T", content: { startId: "msg0000", endId: "msg0003", summary: "a short consolidated summary of the range" }, preserve },
            { sessionID: SES as any, messageID: "a3", ask: async () => {} },
        )
        return s.state.stagedOps[0]
    }

    it("SYNCHRONOUS multi-output message: a compound ref keeps ONE output; its sibling stays a candidate", async () => {
        const s = scene()
        const op = await stage(s, ["msg0001-syncaa"])
        assert.deepEqual(op.preserveCallIds, ["call_syncaa000000"], "exactly the named output")
        assert.equal(
            op.manageableToolIds.includes("call_syncbb000000"),
            true,
            "the README/schema promise: other outputs in that message remain compress candidates",
        )
        assert.equal(op.manageableMessageIds.includes("a1"), false, "its parent is not removed")
    })

    it("ASYNCHRONOUS Task callback: its MESSAGE ref is the whole-message selector", async () => {
        const s = scene()
        const op = await stage(s, ["msg0002"])
        assert.deepEqual(
            op.outputAuthorityEvidence.messagePreserveIds,
            ["cb"],
            "the callback is retained as a whole message, which is the unit the operator text names",
        )
        assert.deepEqual(op.preserveCallIds, [], "and mints no compound-ref preserve")
    })

    it("CONFUSABLE NEGATIVE: the callback's REGION ref is refused at compress's scale", async () => {
        const s = scene()
        const err = await stage(s, ["msg0002-task_result"]).then(
            () => null,
            (e: Error) => e,
        )
        assert.equal(
            err?.message,
            "preserve ref msg0002-task_result: region refs not accepted",
            "the async population predicts its own unit — message ref, never region ref",
        )
    })
})

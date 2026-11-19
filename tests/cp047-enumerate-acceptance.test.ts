/**
 * CP-ctx-047 §10.2 — `enumerate`'s ACCEPTANCE SUITE: browsing, authority, registration, telemetry.
 *
 * WHY THIS LANDS WITH REGISTRATION AND NOT BEFORE. Registration is the advertising act: Block 8 and
 * Block 9b are user-approved text that spells the whole grammar, so a registered command that does
 * not honour its own help is the one outcome worth another session to avoid. This file is what
 * establishes the command honours it, which is why the two are one landing.
 *
 * THE AUTHORITY TEST'S CONTROL IS THE POINT OF THAT SECTION. "Enumerate adds no authority" and
 * "the test observes nothing" produce identical green. §10.2 therefore requires a discriminating
 * control that deliberately admits a diagnostic identity and MUST fail the non-interference
 * assertion — without it the section proves only that nothing was looked at.
 *
 * FINDING E IS DRIVEN END TO END, not asserted from a reading. `MAX_PAYLOAD_BYTES` (8 KiB) is
 * checked only INBOUND, inside `readPayload` (`ipc-server.ts:91,:96`); `jsonResponse` and the CLI's
 * `readIpcResponse` are both unbounded. §4.3 bounds a RESPONSE at 48 KiB, six times that, so the
 * claim is load-bearing and the two numbers are confusable. The test issues a real `Request`
 * through the production fetch handler and asserts a >8 KiB response returns intact.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createSessionState } from "../lib/state/state.js"
import { buildObservationSpine } from "../lib/messages/observation-spine.js"
import { censusComposition, decideObservationCounter } from "../lib/messages/context-observation.js"
import { handleEnumerate, ENUMERATE_HELP } from "../lib/commands/enumerate.js"
import { ICM_CLI_COMMANDS } from "../lib/commands/types.js"
import { createIcmIpcServer } from "../lib/ipc-server.js"
import { LEGACY_MANAGED_PROTECTION } from "./legacy-protection-fixture.js"
import { ipcNativeStub } from "./ipc-native-stub.js"
import { readerShell, shellCredential } from "./ipc-test-credential.js"

const SES = "ses_cp047_accept"
const CALL_A = "toolu_01NFqKaaaa"

const noopLogger: any = {
    info() {},
    debug() {},
    warn() {},
    error() {},
    forSession() {
        return noopLogger
    },
}

function capturingLogger() {
    const records: { message: string; data: any }[] = []
    const logger: any = {
        info(message: string, data?: any) {
            records.push({ message, data })
        },
        debug() {},
        warn() {},
        error() {},
        forSession() {
            return logger
        },
    }
    return { logger, records }
}

function makeConfig(): any {
    return {
        contextAwareness: {
            enabled: true,
            mode: "optimize",
            managementPhaseActive: true,
            managementCycleCount: 0,
            stepProtection: 4,
            positionHints: true,
            promotion: { enabled: true },
        },
        tools: {
            settings: { protectedTools: [] },
            distill: { permission: "allow", showDistillation: false },
            compress: { permission: "ask", showCompression: false, protectedTools: [] },
            prune: { permission: "allow" },
        },
        protectedFilePatterns: [],
        protectedUserMessages: false,
        commands: { enabled: true, protectedTools: [] },
        stepProtection: { enabled: false, steps: 4 },
        hostPermissions: { agentToolPermissions: new Map() },
    }
}

const userMessage = (id: string, text = "a user turn with prose"): any => ({
    info: { id, sessionID: SES, role: "user", time: { created: 1 } },
    parts: [{ type: "text", text, id: `${id}_p`, messageID: id, sessionID: SES }],
})

const assistantTool = (id: string, callID: string, output = "a tool output body"): any => ({
    info: { id, sessionID: SES, role: "assistant", time: { created: 1 } },
    parts: [
        {
            type: "tool",
            callID,
            tool: "bash",
            id: `${id}_t`,
            messageID: id,
            sessionID: SES,
            state: { status: "completed", input: { command: "npm test" }, output },
        },
    ],
})

/** A management-phase session carrying an AVAILABLE spine over a real census walk. */
function stateOver(presented: any[]): any {
    const state: any = createSessionState()
    state.sessionId = SES
    state.transformGeneration++
    state.currentStep = 999
    state.contextAwareness.managementPhaseActive = true

    // ONE binding, given to BOTH — the census that values the forms and the spine that freezes
    // §5.2's re-refinement relation over them. Two `new Map()` literals would let a fixture
    // disagree with itself about the same observation.
    const activeTable = new Map()
    const census = censusComposition({
        messages: presented,
        activeTable,
        activeBlocks: new Map(),
        callbacks: [],
        managedRegionKeys: new Set<string>(),
        withheldRegionKeys: new Set<string>(),
    })
    const spine: any = buildObservationSpine({
        protection: LEGACY_MANAGED_PROTECTION,
        transformGeneration: state.transformGeneration,
        presented,
        census,
        activeTable,
        decision: decideObservationCounter(state),
    })
    assert.equal(
        spine.kind,
        "available",
        "FIXTURE GUARD: the census completed. An unavailable spine routes every call below to the " +
            "unavailable branch, where row assertions pass while observing nothing",
    )
    state.observationSpine = spine

    const indexById = new Map<string, number>()
    presented.forEach((m, i) => {
        const ref = `msg${String(i + 1).padStart(4, "0")}`
        state.messageRefs.byRawId.set(m.info.id, ref)
        state.messageRefs.byRef.set(ref, m.info.id)
        indexById.set(m.info.id, i)
        for (const p of m.parts) {
            if (p.type === "tool") state.toolParameters.set(p.callID, { tool: p.tool, parameters: p.state.input })
        }
    })
    state.presentationCoordinate = {
        transformGeneration: state.transformGeneration,
        indexById,
        total: presented.length,
    }
    return state
}

const readyState = () => stateOver([userMessage("m_user"), assistantTool("m_tool", CALL_A)])

/** Many messages, so a rendered page comfortably exceeds the 8 KiB inbound limit. */
function bigState(n = 220): any {
    const presented: any[] = []
    for (let i = 0; i < n; i++) {
        presented.push(userMessage(`m${i}`, `turn ${i} with a reasonable quantity of prose text in it`))
    }
    return stateOver(presented)
}

const run = (state: any, args: string[], logger: any = noopLogger) =>
    handleEnumerate({ state, config: makeConfig(), logger, args })

const rowsOf = (message: string): string[] =>
    message.split("\n").filter((l) => /^(msg\d{4}|b\d+)/.test(l))

// ============================================================================
// A. Registration — three sites, and NO fourth.
// ============================================================================

describe("CP-ctx-047 §7 item 7 — registration is three sites, the rest derive", () => {
    it("the command list carries it", () => {
        assert.ok((ICM_CLI_COMMANDS as readonly string[]).includes("enumerate"))
    })

    it("Block 8's usage line is present in the shipped CLI text", async () => {
        const cli = await import("node:fs").then((fs) =>
            fs.readFileSync(new URL("../lib/cli.ts", import.meta.url), "utf8"),
        )
        // CRLF-TOLERANT ON PURPOSE: `lib/*.ts` ships with `\r\n`, so anchoring on a bare `\n`
        // after the line content fails against a correct file — an instrument fault that reads
        // exactly like a missing registration.
        assert.match(
            cli,
            /\r?\n {2}enumerate \[class\|msg\] {2}Sizes, position and protection \(management phase\)\r?\n/,
            "byte-exact Block 8 insertion, aligned to the existing description column",
        )
    })

    it("the hook's derived command set and sentinel include it WITHOUT a fourth registration", async () => {
        const hooks = await import("node:fs").then((fs) =>
            fs.readFileSync(new URL("../lib/hooks.ts", import.meta.url), "utf8"),
        )
        assert.match(
            hooks,
            /const CLI_COMMAND_SET = new Set<string>\(ICM_CLI_COMMANDS\)/,
            "the hook DERIVES its set from the command list, so registering there is sufficient",
        )
        assert.doesNotMatch(
            hooks,
            /"enumerate"/,
            "NEGATIVE CONTROL: `hooks.ts` must not name the command itself — a fourth registration " +
                "site is exactly what §7 item 7 forbids",
        )
    })

    it("the IPC route dispatches it, and it is NOT an authority command", async () => {
        const ipc = await import("node:fs").then((fs) =>
            fs.readFileSync(new URL("../lib/ipc-server.ts", import.meta.url), "utf8"),
        )
        assert.match(ipc, /payload\.command === "enumerate"/, "the dispatch branch exists")
        const authorityBlock = ipc.slice(
            ipc.indexOf("const AUTHORITY_COMMANDS"),
            ipc.indexOf("function jsonResponse"),
        )
        assert.doesNotMatch(
            authorityBlock,
            /enumerate/,
            "outside the authority set, so `:306-308` dispatches it outside the mutation lane",
        )
    })

    it("the shipped help is Block 9b, em-dash and all", () => {
        assert.match(ENUMERATE_HELP, /^icm-cmd enumerate \[tools\|regions\|blocks\]/)
        assert.ok(
            ENUMERATE_HELP.includes("one row per message \u2014 size and part count"),
            "U+2014, not an ASCII hyphen — a console renders the two identically",
        )
        assert.ok(ENUMERATE_HELP.endsWith("Management phase only."))
    })

    it("`--help` returns exactly that text", () => {
        const result = run(readyState(), ["--help"])
        assert.equal(result.message, ENUMERATE_HELP, "no paraphrase, no regeneration")
    })
})

// ============================================================================
// B. Browsing (§10.2).
// ============================================================================

describe("CP-ctx-047 §4.1/§4.3 — the views return what they specify and nothing else", () => {
    it("the default messages view returns its WHOLE scope and states no remainder (D-14)", () => {
        const state = stateOver(Array.from({ length: 40 }, (_, i) => userMessage(`m${i}`)))
        const result = run(state, [])
        assert.equal(rowsOf(result.message).length, 40, "no page size exists")
        assert.match(result.message, /exhausted/)
        assert.doesNotMatch(result.message, /remaining:/)
        assert.doesNotMatch(result.message, /continue:/, "an exhausted page prints neither")
    })

    it("`--limit` returns fewer rows, with the remainder and ONE cursor (D-6)", () => {
        const state = stateOver(Array.from({ length: 40 }, (_, i) => userMessage(`m${i}`)))
        const result = run(state, ["--limit", "3"])
        assert.equal(rowsOf(result.message).length, 3)
        assert.match(result.message, /remaining: 37 rows, ~[\d.]+K?; largest ~/)
        assert.equal(
            (result.message.match(/continue: icm-cmd enumerate --after/g) ?? []).length,
            1,
            "one cursor, printed AFTER the page — a second on every page is noise (D-6)",
        )
    })

    it("`--limit` outside 1-999 rejects", () => {
        assert.equal(run(readyState(), ["--limit", "0"]).success, false)
        assert.equal(run(readyState(), ["--limit", "1000"]).success, false)
        assert.equal(run(readyState(), ["--limit", "5"]).success, true, "POSITIVE CONTROL: in range")
    })

    it("`--sort size` orders largest first with ties in default order", () => {
        const state = stateOver([
            userMessage("m1", "x"),
            userMessage("m2", "y".repeat(4000)),
            userMessage("m3", "z".repeat(200)),
        ])
        const rows = rowsOf(run(state, ["--sort", "size"]).message)
        assert.match(rows[0], /^msg0002/, "largest first")
        assert.match(rows[1], /^msg0003/)
        assert.match(rows[2], /^msg0001/)
        const posRows = rowsOf(run(state, []).message)
        assert.match(posRows[0], /^msg0001/, "NEGATIVE CONTROL: position is still the default (D-13)")
    })

    it("a message set lists exactly its members, ranges are inclusive, overlaps list once", () => {
        const state = stateOver(Array.from({ length: 8 }, (_, i) => userMessage(`m${i}`)))
        const result = run(state, ["msg0002..msg0004", "msg0003", "msg0007"])
        const rows = rowsOf(result.message)
        assert.deepEqual(
            rows.map((r) => r.slice(0, 7)),
            ["msg0002", "msg0003", "msg0004", "msg0007"],
            "union, each once, inclusive range, in default order",
        )
    })

    it("a reversed range and an out-of-array ref both reject", () => {
        const state = stateOver(Array.from({ length: 5 }, (_, i) => userMessage(`m${i}`)))
        assert.equal(run(state, ["msg0004..msg0002"]).success, false, "reversed")
        assert.equal(run(state, ["msg0099"]).success, false, "outside the presented array")
        assert.equal(run(state, ["msg0002"]).success, true, "POSITIVE CONTROL")
    })

    it("a class with a message set restricts to that class", () => {
        const state = stateOver([userMessage("m_user"), assistantTool("m_tool", CALL_A)])
        const rows = rowsOf(run(state, ["tools", "msg0002"]).message)
        assert.equal(rows.length, 1)
        assert.match(rows[0], /^msg0002-01NFqK/, "the occurrence, not the message")
    })

    it("band values outside 1-5 reject; duplicate CSV bands normalize", () => {
        assert.equal(run(readyState(), ["--band", "6"]).success, false)
        assert.equal(run(readyState(), ["--band", "0"]).success, false)
        const ok = run(readyState(), ["--band", "1,1,5"])
        assert.equal(ok.success, true)
        assert.match(ok.message, /band 1,5/, "deduplicated and ordered")
    })

    it("cursor-with-selection is rejected WITHOUT mutation", () => {
        const state = readyState()
        const before = state.manageableIdMap.size
        const result = run(state, ["tools", "--after", "Zm9v"])
        assert.equal(result.success, false)
        assert.equal(state.manageableIdMap.size, before)
    })

    it("an unknown cursor returns a NAMED expiry rather than a silent empty page", () => {
        const result = run(readyState(), ["--after", "bm9wZQ"])
        assert.match(result.message, /^expired: unknown cursor/)
    })

    it("continuation walks the scope, and a repeat-read returns the same page", () => {
        const state = stateOver(Array.from({ length: 10 }, (_, i) => userMessage(`m${i}`)))
        const first = run(state, ["--limit", "4"])
        const cursor = /--after (\S+)/.exec(first.message)![1]

        const second = run(state, ["--after", cursor])
        assert.deepEqual(
            rowsOf(second.message).map((r) => r.slice(0, 7)),
            ["msg0005", "msg0006", "msg0007", "msg0008", "msg0009", "msg0010"],
            "continues from where it stopped, admitting no new members behind the cursor",
        )
        const repeat = run(state, ["--after", cursor])
        assert.equal(repeat.message, second.message, "re-reading a page returns it")
    })

    it("a scope survives ordinary activity — new tail material does not restart a walk", () => {
        const state = stateOver(Array.from({ length: 10 }, (_, i) => userMessage(`m${i}`)))
        const first = run(state, ["--limit", "4"])
        const cursor = /--after (\S+)/.exec(first.message)![1]

        state.currentStep += 5
        state.promotedCallIds.add("toolu_unrelated")

        const second = run(state, ["--after", cursor])
        assert.doesNotMatch(second.message, /^(restart|expired)/, "§4.3: promotions do not invalidate")
        assert.ok(rowsOf(second.message).length > 0)
    })

    it("applied management RESTARTS a walk with a named result", () => {
        const state = stateOver(Array.from({ length: 10 }, (_, i) => userMessage(`m${i}`)))
        const cursor = /--after (\S+)/.exec(run(state, ["--limit", "4"]).message)![1]
        state.queueApplicationGeneration++
        assert.match(run(state, ["--after", cursor]).message, /^restart: management was applied/)
    })

    it("a prior-phase cursor EXPIRES rather than restarting", () => {
        const state = stateOver(Array.from({ length: 10 }, (_, i) => userMessage(`m${i}`)))
        const cursor = /--after (\S+)/.exec(run(state, ["--limit", "4"]).message)![1]
        state.contextAwareness.managementCycleCount++
        assert.match(run(state, ["--after", cursor]).message, /^expired: phase changed/)
    })

    it("a row states exceptions only — no `eligible` token anywhere", () => {
        const result = run(readyState(), ["tools"])
        assert.doesNotMatch(result.message, /eligible/)
        assert.match(result.message, /msg0002-01NFqK/, "POSITIVE: a row really rendered")
    })
})

// ============================================================================
// C. Authority — and the control that makes the section mean something.
// ============================================================================

const authoritySnapshot = (state: any) => ({
    map: [...state.manageableIdMap.entries()].sort(),
    grants: [...state.promotedCallIds].sort(),
    ops: state.stagedOps.length,
    toolIds: [...state.toolIdList].sort(),
})

/**
 * A scope of TOOL OCCURRENCES, which is what makes the section below able to fail.
 *
 * THE FIRST VERSION OF THIS FIXTURE WAS DEGENERATE, and the mutation campaign is what exposed it.
 * It used ten text-only user messages under the default MESSAGES view, so `occurrenceRef`'s tool
 * branch never executed — a mutation that admitted every displayed ref into the map killed nothing
 * here, while killing a handler-suite test that happened to carry one tool part. The control
 * beside it still passed, because the control exercised the COMPARATOR on hand-made data rather
 * than the FIXTURE the handler actually produces. A fixture that cannot express a difference
 * cannot test it, and a control that never meets the fixture cannot reveal that.
 */
function toolScopeState(n = 10): any {
    const presented: any[] = []
    for (let i = 0; i < n; i++) {
        presented.push(assistantTool(`m${i}`, `toolu_c${String(i).padStart(6, "0")}`))
    }
    return stateOver(presented)
}

describe("CP-ctx-047 §10.2 — enumerate adds no authority", () => {
    it("creation, continuation and repeat all leave authority unchanged", () => {
        const state = toolScopeState(10)
        const before = authoritySnapshot(state)

        const first = run(state, ["tools", "--limit", "4"])
        const cursor = /--after (\S+)/.exec(first.message)![1]
        const second = run(state, ["--after", cursor])
        const repeat = run(state, ["--after", cursor])

        assert.equal(
            first.success && second.success && repeat.success,
            true,
            "POSITIVE CONTROL: all three calls really ran",
        )
        assert.match(
            first.message,
            /msg\d{4}-c00000/,
            "FIXTURE GUARD: the page really DISPLAYED computed refs. Without a rendered ref there " +
                "is no admission for the assertion below to detect, and it would pass vacuously",
        )
        assert.ok(rowsOf(second.message).length > 0, "and the continuation produced rows too")
        assert.deepEqual(authoritySnapshot(state), before, "the admitted map, grants and queue are untouched")
    })

    it("CONTROL: the SAME comparator FAILS when a diagnostic identity is deliberately admitted", () => {
        const state = stateOver(Array.from({ length: 10 }, (_, i) => userMessage(`m${i}`)))
        const before = authoritySnapshot(state)

        // The defect the property forbids, performed deliberately: writing a displayed ref into
        // the admitted map. §4.2 — "populating it for display would silently widen what the body
        // tools accept."
        state.manageableIdMap.set("msg0002-01NFqK", CALL_A)

        assert.notDeepEqual(
            authoritySnapshot(state),
            before,
            "WITHOUT THIS THE SECTION ABOVE PROVES NOTHING. A comparator blind to admission would " +
                "report 'adds no authority' and 'observes nothing' identically green; this shows " +
                "it can tell them apart",
        )
    })
})

// ============================================================================
// D. Finding E — a >8 KiB response returns intact through the REAL request path.
// ============================================================================

describe("CP-ctx-047 §4.3 — the 8 KiB payload limit is INBOUND only", () => {
    it("a response far larger than MAX_PAYLOAD_BYTES returns intact end to end", async () => {
        const state = bigState(220)
        const priorBun = (globalThis as any).Bun
        const box: { fetch: ((r: Request) => Response | Promise<Response>) | null } = { fetch: null }
        ;(globalThis as any).Bun = {
            serve(options: any) {
                box.fetch = options.fetch
                return { port: 9999, unref() {}, stop() {} }
            },
        }
        try {
            const server = createIcmIpcServer({
                client: {},
                native: ipcNativeStub(new Map([[SES, state]])).native,
                config: makeConfig(),
                logger: noopLogger,
            })
            assert.ok(box.fetch, "FIXTURE GUARD: the production fetch handler was captured")

            const response = await box.fetch!(
                new Request("http://127.0.0.1:9999/command", {
                    method: "POST",
                    headers: {
                        Authorization: `Bearer ${shellCredential(server, readerShell(SES))}`,
                        "Content-Type": "application/json",
                    },
                    body: JSON.stringify({ command: "enumerate", args: [], sessionId: SES }),
                }),
            )

            assert.equal(response.status, 200, "the request itself was small and passed readPayload")
            const parsed = (await response.json()) as { success: boolean; message: string }
            assert.equal(parsed.success, true)

            const bytes = Buffer.byteLength(parsed.message, "utf8")
            assert.ok(
                bytes > 8 * 1024,
                `FIXTURE GUARD: the response must actually EXCEED 8 KiB to test anything (was ${bytes})`,
            )
            assert.equal(
                rowsOf(parsed.message).length,
                220,
                "every row survived — `jsonResponse` and `readIpcResponse` apply no outbound bound, " +
                    "so §4.3's 48 KiB response budget holds against an 8 KiB INBOUND limit",
            )
        } finally {
            ;(globalThis as any).Bun = priorBun
        }
    })
})

// ============================================================================
// E. Telemetry (§7 item 7, §10.6).
// ============================================================================

describe("CP-ctx-047 §10.6 — every successful query and continuation logs one record", () => {
    it("a continuation logs `continuation: true`, and rejects log nothing", () => {
        const state = stateOver(Array.from({ length: 10 }, (_, i) => userMessage(`m${i}`)))
        const { logger, records } = capturingLogger()

        const first = run(state, ["--limit", "4"], logger)
        const cursor = /--after (\S+)/.exec(first.message)![1]
        run(state, ["--after", cursor], logger)
        run(state, ["--band", "9"], logger) // rejected

        const completed = records.filter((r) => r.message === "enumerate completed")
        assert.equal(completed.length, 2, "two successes, and the reject is not one of them")
        assert.equal(completed[0].data.continuation, false)
        assert.equal(completed[1].data.continuation, true)
        assert.equal(completed[0].data.remainderReported, true, "the limited page reported a remainder")
    })
})

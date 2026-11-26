/**
 * CP-ctx-092 C3 — compress's range-resolution fault text.
 *
 * DCP's "Failed to map boundary matches back to raw messages" (five sites) and the "Failed to resolve
 * boundary IDs" guard (two sites) named an internal step and gave the agent nothing to act on
 * (context-management:1989). No agent input reaches any of them: `buildBoundaryReferenceLookup` admits
 * exactly the rows `resolveRange` admits and always records the IDs, over the one raw array
 * `buildSearchContext` indexes. They report an inconsistency inside ICM, so they now share one
 * refusal in CP-ctx-087's register, thrown as `RangeResolutionFaultError` with the step in `site` for
 * the operator log.
 *
 *   T-92g  each reachable-in-unit fault site throws the shared refusal with its site, as a plain Error
 *   T-92g  control: the same functions on a consistent context return what they always did
 *   T-92h  source: neither old phrase remains in lib/, every former site throws the fault, and the
 *          compress tool's catch logs the site
 */
import assert from "node:assert/strict"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { describe, it } from "node:test"
import { fileURLToPath } from "node:url"
import {
    RANGE_RESOLUTION_FAULT_REFUSAL,
    RangeResolutionFaultError,
    resolveAnchorMessageId,
    resolveRange,
    type BoundaryReference,
    type SearchContext,
} from "../lib/tools/compress-utils.js"
import { productionFixture } from "./cp054-production-fixture.js"
import { createCompressTool } from "./kernel-tool-context.js"

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..")
const SUFFIX = "This call staged nothing and did not change your queue."
const SESSION = "ses_cp092_fault"

const info = (id: string, role: "user" | "assistant"): any => ({
    id,
    sessionID: SESSION,
    role,
    time: { created: 100 },
    ...(role === "user" ? { agent: "build", model: { providerID: "anthropic", modelID: "claude-opus-5" } } : {}),
})
const text = (messageID: string, value: string): any => ({ id: `${messageID}_p`, messageID, sessionID: SESSION, type: "text", text: value })

function context(messages: any[]): SearchContext {
    return {
        rawMessages: messages,
        rawMessagesById: new Map(messages.map((m) => [m.info.id, m])),
        rawIndexById: new Map(messages.map((m, index) => [m.info.id, index])),
        summaryByBlockId: new Map(),
    }
}

function fault(run: () => unknown, site: string): void {
    assert.throws(run, (error: unknown) => {
        assert.ok(error instanceof RangeResolutionFaultError, "a RangeResolutionFaultError")
        assert.equal(error.message, RANGE_RESOLUTION_FAULT_REFUSAL)
        assert.equal(error.site, site)
        assert.equal(error.name, "Error", "reads as every other refusal however a host renders a tool error")
        return true
    })
}

describe("CP-ctx-092 C3 — range-resolution fault text", () => {
    it("T-92g: the refusal is in CP-ctx-087's register and names no internal step", () => {
        assert.ok(RANGE_RESOLUTION_FAULT_REFUSAL.startsWith("Compress failed: "))
        assert.equal(RANGE_RESOLUTION_FAULT_REFUSAL.split(SUFFIX).length - 1, 1)
        assert.ok(RANGE_RESOLUTION_FAULT_REFUSAL.includes("not a problem with the IDs you gave"))
        assert.ok(RANGE_RESOLUTION_FAULT_REFUSAL.includes("an internal ICM error"))
        assert.ok(RANGE_RESOLUTION_FAULT_REFUSAL.endsWith("Retry the call once; if it fails again, continue without this compress and mention the error in your response."))
        for (const step of ["boundary matches", "raw messages", "resolve boundary IDs"])
            assert.equal(RANGE_RESOLUTION_FAULT_REFUSAL.includes(step), false, step)
    })

    it("T-92g: a reference without its message ID fails as the fault, both kinds", () => {
        fault(() => resolveAnchorMessageId({ kind: "message", rawIndex: 0 }), "anchor-message-id")
        fault(() => resolveAnchorMessageId({ kind: "compressed-block", rawIndex: 0, blockId: 1 }), "anchor-message-id")
    })

    it("T-92g: a resolved range that holds no message fails as the fault", () => {
        // An index that disagrees with the lookup: the reference points at a row resolveRange skips
        // (an empty user message is not a visible host message). Only an inconsistent context does this.
        const hidden = { info: info("msg_hidden", "user"), parts: [] }
        const ref: BoundaryReference = { kind: "message", rawIndex: 0, messageId: "msg_hidden" }
        fault(() => resolveRange(context([hidden]), ref, ref), "range-messages")
    })

    it("T-92g control: on a consistent context the same functions return what they always did", () => {
        const messages = [
            { info: info("msg_u", "user"), parts: [text("msg_u", "do the thing")] },
            { info: info("msg_a", "assistant"), parts: [text("msg_a", "done")] },
        ]
        const start: BoundaryReference = { kind: "message", rawIndex: 0, messageId: "msg_u" }
        const end: BoundaryReference = { kind: "message", rawIndex: 1, messageId: "msg_a" }
        assert.deepEqual(resolveRange(context(messages), start, end).messageIds, ["msg_u", "msg_a"])
        assert.equal(resolveAnchorMessageId(start), "msg_u")
        assert.equal(resolveAnchorMessageId({ kind: "compressed-block", rawIndex: 0, blockId: 1, anchorMessageId: "msg_u" }), "msg_u")
    })

    // The re-review's witness: a policy view whose trusted end row has an empty raw ID (an inconsistent
    // view, not anything an agent can send). The receipt-boundary guard fired AFTER staging, so the call
    // queued a compress and then said it staged nothing. The guard now runs before the queue commit.
    for (const arm of ["inconsistent view", "control: valid range", "control: unavailable end ID"] as const) {
        it(`T-92i (${arm}): the real compress handler ${arm === "control: valid range" ? "stages" : "stages nothing"}`, async () => {
            const f = productionFixture()
            f.ready()
            await f.own("compress-author")
            const [start, end] = [f.ref("R1"), f.ref("R2")]
            if (arm === "inconsistent view") {
                const row = f.raw.find((m) => m.info.id === "R2")!
                ;(row.info as any).id = ""
                f.state.messageRefs.byRef.set(end, "")
                f.state.messageRefs.byRawId.delete("R2")
                f.state.messageRefs.byRawId.set("", end)
            }
            f.state.contextAwareness.lastManagementTimestamp = 12345
            f.state.turnHasUnresolvedManagementRetry = false
            const plan = f.state.planGeneration
            const before = f.events.length
            const run = createCompressTool(f.context).execute(
                { topic: "cp092 fault", content: { startId: start, endId: arm === "control: unavailable end ID" ? "msg9999" : end,
                    summary: "A consolidated summary of the selected range." } } as any,
                f.callContext("compress-author", "compress-call"),
            )
            const events = () => f.events.slice(before)
            const faultLog = () => events().filter((e) => e.message === "Compress refused - range resolution fault")
            if (arm === "control: valid range") {
                assert.match(String(await run), /^Queued compress for message range /)
                assert.equal(f.state.stagedOps.length, 1)
                assert.equal(faultLog().length, 0)
                return
            }
            await assert.rejects(run, (error: any) => {
                if (arm === "inconsistent view") assert.equal(error?.message, RANGE_RESOLUTION_FAULT_REFUSAL)
                else assert.match(String(error?.message), /endId msg9999 is not available in the current conversation context/)
                return true
            })
            assert.equal(f.state.stagedOps.length, 0, "nothing staged")
            assert.equal(f.state.planGeneration, plan, "the plan is not recomposed")
            assert.equal(events().some((e) => e.message === "Operation staged"), false, "no staging was logged")
            assert.equal(f.state.contextAwareness.lastManagementTimestamp, 12345)
            assert.equal(f.state.lastManagementSucceeded, false)
            assert.equal(f.state.turnHasUnresolvedManagementRetry, true)
            if (arm === "inconsistent view") {
                assert.deepEqual(faultLog().map((e) => e.fields), [{ site: "boundary-message-id", messageID: "compress-author", callID: "compress-call" }])
                assert.equal(faultLog()[0].level, "warn")
            } else {
                assert.equal(faultLog().length, 0, "an ordinary unavailable ID is not the fault")
            }
        })
    }

    it("T-92h: neither old phrase remains in lib/; every former site throws the fault; the catch logs its site", () => {
        const files: string[] = []
        const walk = (dir: string) => {
            for (const name of readdirSync(dir)) {
                const path = join(dir, name)
                if (statSync(path).isDirectory()) walk(path)
                else if (path.endsWith(".ts")) files.push(path)
            }
        }
        walk(join(REPO, "lib"))
        assert.ok(files.length > 50, "PREMISE: the walk reads lib/")
        for (const file of files) {
            const source = readFileSync(file, "utf8")
            for (const phrase of ["Failed to map boundary matches", "Failed to resolve boundary IDs"])
                assert.equal(source.includes(phrase), false, `${file}: ${phrase}`)
        }
        const utils = readFileSync(join(REPO, "lib", "tools", "compress-utils.ts"), "utf8")
        const compress = readFileSync(join(REPO, "lib", "tools", "compress.ts"), "utf8")
        const throws = (source: string, site: string) => source.split(`throw new RangeResolutionFaultError("${site}")`).length - 1
        assert.equal(throws(utils, "boundary-ids"), 2)
        assert.equal(throws(utils, "range-messages"), 1)
        assert.equal(throws(utils, "anchor-message-id"), 2)
        assert.equal(throws(compress, "boundary-message-id"), 2)
        assert.match(compress, /if \(error instanceof RangeResolutionFaultError\) \{\s*logger\.warn\("Compress refused - range resolution fault", \{\s*site: error\.site,/)
    })
})

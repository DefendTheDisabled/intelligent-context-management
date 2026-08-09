import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, readdirSync, statSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { setContextCount } from "../lib/state/context-count.js"
import { createSessionState, resetSessionState } from "../lib/state/state.js"

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const LIB = join(ROOT, "lib")

function sourceFiles(directory: string): string[] {
    return readdirSync(directory).flatMap((entry) => {
        const path = join(directory, entry)
        return statSync(path).isDirectory() ? sourceFiles(path) : path.endsWith(".ts") ? [path] : []
    })
}

describe("CP-046 context-count provenance invariant", () => {
    it("pairs measured, derived, and null updates structurally", () => {
        const state = createSessionState()

        setContextCount(state, { count: 10_000, usagePct: 10, provenance: "measured" })
        assert.deepEqual(
            {
                count: state.contextAwareness.lastTokenCount,
                usagePct: state.contextAwareness.lastUsagePct,
                provenance: state.contextAwareness.lastTokenCountProvenance,
            },
            { count: 10_000, usagePct: 10, provenance: "measured" },
        )

        setContextCount(state, { count: 8_000, usagePct: null, provenance: "derived" })
        assert.deepEqual(
            {
                count: state.contextAwareness.lastTokenCount,
                usagePct: state.contextAwareness.lastUsagePct,
                provenance: state.contextAwareness.lastTokenCountProvenance,
            },
            { count: 8_000, usagePct: null, provenance: "derived" },
        )

        setContextCount(state, { count: null, usagePct: null, provenance: null })
        assert.equal(state.contextAwareness.lastTokenCount, null)
        assert.equal(state.contextAwareness.lastTokenCountProvenance, null)
    })

    it("keeps whole-object creation and full reset paired at null", () => {
        const state = createSessionState()
        assert.equal(state.contextAwareness.lastTokenCount, null)
        assert.equal(state.contextAwareness.lastTokenCountProvenance, null)

        setContextCount(state, { count: 12_000, usagePct: 12, provenance: "derived" })
        resetSessionState(state)
        assert.equal(state.contextAwareness.lastTokenCount, null)
        assert.equal(state.contextAwareness.lastTokenCountProvenance, null)
    })

    it("rejects production count/provenance assignments outside the structural setter", () => {
        const offenders = sourceFiles(LIB).flatMap((path) => {
            const source = readFileSync(path, "utf8")
            const directCount = /contextAwareness\.lastTokenCount\s*=(?!=)/g.test(source)
            const directProvenance = /contextAwareness\.lastTokenCountProvenance\s*=(?!=)/g.test(
                source,
            )
            return directCount || directProvenance
                ? [relative(ROOT, path).replaceAll("\\", "/")]
                : []
        })

        assert.deepEqual(offenders, ["lib/state/context-count.ts"])
    })
})

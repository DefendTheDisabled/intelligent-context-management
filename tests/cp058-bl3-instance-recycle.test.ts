import assert from "node:assert/strict"
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { describe, it } from "node:test"
import {
    DEEPSEEK_V4_PRO_COMPACT_ARTIFACT,
    loadDeepseekV4ProCompactCounterSync,
} from "../lib/accounting/deepseek-v4-pro-compact.js"
import {
    GEMMA_4_E4B_IT_COMPACT_ARTIFACT,
    loadGemma4E4bItCompactCounter,
    loadGemma4E4bItCompactCounterSync,
} from "../lib/accounting/gemma-4-e4b-it-compact.js"
import {
    resetVocabularyEngineCachesForTests,
    vocabularyEngineTelemetry,
} from "../lib/accounting/vocabulary-engine.js"
import {
    getWebAssemblyHost,
    supportsSynchronousInstantiation,
    type WasmModule,
} from "../lib/accounting/webassembly-runtime.js"

/**
 * CP-ctx-058 Phase B, B-L3 item 0 — the instance recycle, through the REAL facade.
 *
 * WHY THERE IS A RECYCLE AT ALL. WebAssembly linear memory only ever grows, so a counting workspace
 * returns to the module's allocator but never to the process. Measured: a second large body costs
 * nothing, and a later small one never brings the figure down. Dropping the instance is the only
 * mechanism that returns an engine to its table-sized footprint, and it is cheap because the compiled
 * module is cached — so a re-bind is a table read, a digest check, a decompress and an instantiate.
 *
 * WHAT MAKES THESE LEAVES DISCRIMINATING RATHER THAN VACUOUS. "Resident equals steady after a large
 * body" is exactly what a BLIND instrument reports too — one that cannot see growth at all would pass
 * it every time. So the first leaf is a confusable negative through the identical telemetry: a body
 * that grows an instance WITHOUT crossing the margin must show `resident > steady` and zero recycles.
 * Only once the instrument is shown able to see un-recovered growth does the recovery leaf mean
 * anything. The two rules make this cheap to arrange: rule 2 grows ~1x the body and rule 1 ~43x, so
 * one margin puts them on opposite sides of the trigger at comparable body sizes.
 */

const ASSET_DIR = path.join(import.meta.dirname, "..", "lib", "accounting", "assets")
const pad = (unit: string, bytes: number) => unit.repeat(Math.ceil(bytes / unit.length)).slice(0, bytes)
const PROSE = "The quick brown fox, 123 jumps over 42 lazy dogs! "

/** Rule 1 grows ~43x the body, so this clears the 4 MiB margin with room to spare (~8 MiB). */
const CROSSES_MARGIN = pad(PROSE, 192 * 1024)
/** Rule 2 grows ~1x the body, so this grows the instance measurably and stays well under the margin. */
const GROWS_WITHOUT_CROSSING = pad(PROSE, 1024 * 1024)

function stageAssets(label: string): URL {
    const dir = mkdtempSync(path.join(tmpdir(), `icm-bl3-${label}-`))
    for (const sub of ["gemma-4-e4b-it", "deepseek-v4-pro"]) {
        mkdirSync(path.join(dir, sub), { recursive: true })
    }
    for (const file of [
        "bpec_wasm.wasm",
        "bpec-wasm.json",
        "gemma-4-e4b-it/selected-profile.json",
        "deepseek-v4-pro/selected-profile.json",
        GEMMA_4_E4B_IT_COMPACT_ARTIFACT.file,
        DEEPSEEK_V4_PRO_COMPACT_ARTIFACT.file,
    ]) {
        copyFileSync(path.join(ASSET_DIR, file), path.join(dir, file))
    }
    return pathToFileURL(`${dir}${path.sep}`)
}

describe("CP-ctx-058 B-L3 — the compact core returns an outgrown instance to its steady footprint", () => {
    it("CONTROL: growth below the margin is VISIBLE and is deliberately not recycled", () => {
        // The calibration for every leaf below. If this shows `resident === steady`, the telemetry
        // cannot see un-recovered growth, and "resident returned to steady" elsewhere would be a
        // property of the instrument rather than of the recycle.
        resetVocabularyEngineCachesForTests()
        const counter = loadDeepseekV4ProCompactCounterSync()
        const fresh = vocabularyEngineTelemetry()
        assert.equal(fresh.residentBytes, fresh.steadyBytes, "PREMISE: a newly bound instance is at steady")
        assert.ok(counter.count(GROWS_WITHOUT_CROSSING) > 0)
        const after = vocabularyEngineTelemetry()
        assert.ok(
            after.residentBytes > after.steadyBytes,
            `the instrument must SEE growth: resident ${after.residentBytes} vs steady ${after.steadyBytes}`,
        )
        assert.equal(after.recycles, 0, "growth under the margin must not pay for a re-bind")
    })

    it("recycles an instance that crosses the margin, returning it to steady", () => {
        resetVocabularyEngineCachesForTests()
        const counter = loadGemma4E4bItCompactCounterSync()
        assert.equal(vocabularyEngineTelemetry().recycles, 0)
        assert.ok(counter.count(CROSSES_MARGIN) > 0)
        const after = vocabularyEngineTelemetry()
        assert.equal(after.recycles, 1, "one body over the margin is one re-bind, not none and not many")
        assert.equal(
            after.residentBytes,
            after.steadyBytes,
            "after a recycle the engine must sit at its table-sized floor",
        )
        assert.equal(after.recycleStoodDown, 0)
    })

    it("re-binds an INSTANCE without recompiling the MODULE", () => {
        // The recycle must not undo the sharing property B-L2 established: the compile is the
        // expensive half, and a recycle that recompiled would make recovery cost more than it saves.
        resetVocabularyEngineCachesForTests()
        const counter = loadGemma4E4bItCompactCounterSync()
        const before = vocabularyEngineTelemetry()
        assert.deepEqual({ m: before.modules, i: before.instances }, { m: 1, i: 1 })
        counter.count(CROSSES_MARGIN)
        const after = vocabularyEngineTelemetry()
        assert.equal(after.modules, 1, "a recycle reuses the cached compiled module")
        assert.equal(after.instances, 2, "a recycle builds a new instance")
        assert.equal(after.cachedVocabularies, 1, "the replacement takes the same cache slot")
    })

    it("counts identically across a recycle, and keeps counting through the replacement", () => {
        // A counter that captured one instance would keep answering from an instance this module had
        // already replaced — still correct, while holding the memory the recycle exists to release.
        resetVocabularyEngineCachesForTests()
        const counter = loadGemma4E4bItCompactCounterSync()
        const probe = "def f(x):\n    return x ** 2  # 中文 comment\n"
        const before = counter.count(probe)
        counter.count(CROSSES_MARGIN)
        assert.ok(vocabularyEngineTelemetry().recycles >= 1, "PREMISE: a recycle actually happened")
        assert.equal(counter.count(probe), before, "the count must not depend on which instance served it")
        // And the replacement is itself recyclable, rather than a one-shot.
        counter.count(CROSSES_MARGIN)
        const after = vocabularyEngineTelemetry()
        assert.equal(after.recycles, 2)
        assert.equal(after.residentBytes, after.steadyBytes)
    })

    it("does NOT recycle an instance the CALLER constructed", async () => {
        // A caller that supplies `instantiate` owns that instance's lifetime. Replacing it with one
        // this module built would discard exactly the thing they asked to control — so the unshared
        // path carries no re-bind, and is not cached either.
        resetVocabularyEngineCachesForTests()
        let constructed = 0
        const counter = await loadGemma4E4bItCompactCounter({
            // Through the product's own host accessor rather than the `WebAssembly` global, which the
            // typecheck config does not expose as a value — and which would be a second way of
            // reaching the runtime beside the one the loader uses.
            instantiate: (module: WasmModule) => {
                constructed += 1
                const host = getWebAssemblyHost()
                if (host === null || !supportsSynchronousInstantiation(host)) {
                    throw new Error("PREMISE: this host cannot instantiate synchronously")
                }
                return new host.Instance(module, {})
            },
        })
        assert.ok(counter.count(CROSSES_MARGIN) > 0)
        const after = vocabularyEngineTelemetry()
        assert.equal(constructed, 1, "PREMISE: the caller's own instantiate was the one used")
        assert.equal(after.recycles, 0, "a caller-owned instance is never replaced underneath them")
        assert.equal(after.cachedVocabularies, 0, "and it is not cached, so nothing else can reach it")
    })

    it("STANDS DOWN rather than failing the count when a re-bind cannot succeed", () => {
        // A recycle recovers memory; it establishes nothing about the count that just succeeded. So a
        // re-bind failure must never convert a correct answer into an exception about housekeeping.
        resetVocabularyEngineCachesForTests()
        const assetDirectory = stageAssets("standdown")
        const counter = loadGemma4E4bItCompactCounterSync({ assetDirectory })
        // Break the table AFTER binding, so only the re-bind's own read can fail.
        writeFileSync(new URL(GEMMA_4_E4B_IT_COMPACT_ARTIFACT.file, assetDirectory), Buffer.alloc(64))
        const value = counter.count(CROSSES_MARGIN)
        assert.ok(value > 0, "the count itself must still return")
        const after = vocabularyEngineTelemetry()
        assert.equal(after.recycles, 0, "the re-bind did not succeed")
        assert.equal(after.recycleStoodDown, 1, "and the policy recorded that it stood down")
        // Still counting, and no longer retrying a re-bind that is known to fail.
        assert.equal(counter.count(CROSSES_MARGIN), value)
        assert.equal(vocabularyEngineTelemetry().recycleStoodDown, 1)
    })
})

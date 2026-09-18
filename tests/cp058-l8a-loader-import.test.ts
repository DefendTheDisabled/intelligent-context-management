import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createOrdinaryCounterRegistry } from "../lib/accounting/registry.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import {
    DEEPSEEK_V4_PRO_BODY_COUNTER_DESCRIPTOR,
    GEMMA_4_E4B_IT_BODY_COUNTER_DESCRIPTOR,
    GLM_5_3_BODY_COUNTER_DESCRIPTOR,
    loadDeepseekV4ProBodyCounter,
    loadGemma4E4bItBodyCounter,
    loadGlm53BodyCounter,
} from "../lib/accounting/hf-json-body-counter.js"

/**
 * CP-ctx-058 L8a — T8's REMAINING arm: the shared loader failing at `await import`, AFTER its
 * bytes verify.
 *
 * WHAT THIS CLOSES. `cp058-phase-b-lifecycle.test.ts` drives one shared loader cause to three
 * distinct dependencies, but at loader-identity VERIFICATION, and records the import call itself as
 * unexercised (plan §7.63 deviation 3). Both stages raise the SAME code, `loader-identity`, so
 * "three profiles failed with loader-identity" does NOT establish which stage produced it — that is
 * precisely the confusion this suite has to resolve rather than inherit.
 *
 * THE DISCRIMINATOR is the reason text, because only the import stage can claim the bytes already
 * verified (`vocabulary-asset-engine.ts:376`). So this suite runs the two stages through the same
 * assertion and REQUIRES OPPOSITE RESULTS:
 *
 *   import stage (child, overlay)        → loader-identity  AND  /after its bytes verified/
 *   verification stage (in-process)      → loader-identity  AND  NOT /after its bytes verified/
 *
 * A discriminator that cannot fail on the confusable case is not evidence, and the verification
 * arm is the confusable case — same code, same three profiles, same one cause.
 *
 * ⚠ WHY A CHILD PROCESS. The failure is produced by a `load` hook (see the overlay's docblock),
 * which is process-wide: registering it in this process would break `@huggingface/tokenizers` for
 * every other suite in the run. The child confines it, and the overlay fails closed (exit 90) if
 * the import it exists to intercept never happened.
 */

interface Produced {
    failures: Record<
        string,
        { ready: boolean; code: string | null; reason: string | null; dependencyId: string | null }
    >
    unaffected: Record<string, { ready: boolean; count: number | null; expected: number | null }>
    warningProfileIds: string[]
}

const HF_PROFILES = ["glm53Literal", "deepseekV4ProLiteral", "gemma4E4bItLiteral"] as const
/** The one phrase only the import stage can truthfully say. */
const IMPORT_STAGE = /after its bytes verified/

let cached: Produced | undefined
function produce(): Produced {
    if (cached) return structuredClone(cached)
    const child = spawnSync(
        process.execPath,
        [
            "--import",
            "./tests/xdg-isolate.mjs",
            "--import",
            "tsx",
            "--import",
            "./tests/cp058-loader-import-failure-overlay.mjs",
            "./tests/cp058-loader-import-failure-producer.ts",
        ],
        {
            cwd: new URL("../", import.meta.url),
            env: { ...process.env, CP058_LOADER_IMPORT_FAILURE: "1" },
            encoding: "utf8",
            maxBuffer: 8 * 1024 * 1024,
        },
    )
    assert.equal(child.status, 0, child.stderr)
    // PREMISE, NOT DECORATION. Without this the whole suite is satisfiable by a run in which the
    // import never happened and something earlier failed instead — the exact substitution the
    // discriminator exists to catch.
    assert.match(
        child.stderr,
        /CP058 loader-import overlay: @huggingface\/tokenizers import intercepted [1-9]\d* time\(s\)/,
        "PREMISE: the overlay genuinely intercepted the loader's import",
    )
    const body = child.stdout.match(/<<<CP058_T8_IMPORT_JSON>>>([\s\S]*?)<<<END>>>/)
    assert.ok(body, `producer emitted no JSON document; stdout was: ${child.stdout}`)
    cached = JSON.parse(body[1]) as Produced
    return structuredClone(cached)
}

describe("CP-ctx-058 L8a — T8: the shared loader fails AT `await import`, after its bytes verify", () => {
    it("one import-stage cause disables exactly the three HF profiles, on three distinct dependencies", () => {
        const produced = produce()
        const dependencyIds = new Set<string>()
        for (const profileId of HF_PROFILES) {
            const failure = produced.failures[profileId]
            assert.equal(failure.ready, false, profileId)
            assert.equal(failure.code, "loader-identity", profileId)
            // The stage, not merely the code.
            assert.match(failure.reason ?? "", IMPORT_STAGE, profileId)
            assert.match(failure.reason ?? "", /cannot execute on this host/, profileId)
            dependencyIds.add(failure.dependencyId ?? "")
        }
        // THREE DISTINCT DEPENDENCIES from ONE cause — the property the verification arm also
        // establishes, re-established here at the stage Rev 2 §3 actually named.
        assert.equal(dependencyIds.size, 3)
        assert.deepEqual(produced.warningProfileIds, [
            "deepseekV4ProLiteral",
            "gemma4E4bItLiteral",
            "glm53Literal",
        ])
    })

    it("the unrelated dependencies keep COUNTING — measured against the official row, not assumed ready", () => {
        const produced = produce()
        const kimi = produced.unaffected.kimiK3Literal
        assert.equal(kimi.ready, true)
        // `ready` alone would survive a counter that resolved to legacy arithmetic. The official
        // count is what makes this "still counting CORRECTLY".
        assert.ok(typeof kimi.expected === "number" && kimi.expected > 0, "fixture premise: a real expected count")
        assert.equal(kimi.count, kimi.expected)
        assert.equal(produced.unaffected.o200kBaseLiteral.ready, true)
        assert.equal(produced.unaffected.claudeUtokV5Opus.ready, true)
    })

    it("NEGATIVE CONTROL: the verification stage raises the SAME code and must NOT match the import discriminator", async () => {
        // The confusable case, run through the identical assertion. If this reason also said "after
        // its bytes verified", the test above would be satisfied by either stage and would establish
        // nothing about which one ran.
        const brokenLoaderRoot = mkdtempSync(join(tmpdir(), `cp058-noloader-verify-${process.pid}-`))
        const warnings: { message: string; details: unknown }[] = []
        const registry = await createOrdinaryCounterRegistry({
            legacyCounter: LEGACY_BODY_COUNTER,
            logger: { warn: (message, details) => warnings.push({ message, details }) },
            profiles: (
                [
                    [GLM_5_3_BODY_COUNTER_DESCRIPTOR, loadGlm53BodyCounter],
                    [DEEPSEEK_V4_PRO_BODY_COUNTER_DESCRIPTOR, loadDeepseekV4ProBodyCounter],
                    [GEMMA_4_E4B_IT_BODY_COUNTER_DESCRIPTOR, loadGemma4E4bItBodyCounter],
                ] as const
            ).map(([descriptor, load]) => ({
                descriptor,
                load: () =>
                    (load as (options: { dependencyRoot: string }) => Promise<never>)({
                        dependencyRoot: brokenLoaderRoot,
                    }),
            })),
        })
        for (const descriptor of [
            GLM_5_3_BODY_COUNTER_DESCRIPTOR,
            DEEPSEEK_V4_PRO_BODY_COUNTER_DESCRIPTOR,
            GEMMA_4_E4B_IT_BODY_COUNTER_DESCRIPTOR,
        ]) {
            const result = await registry.prepareDescriptor(descriptor)
            assert.equal(result?.ready, false, descriptor.profileId)
            // SAME CODE — which is why the code alone cannot identify the stage.
            assert.equal(result?.failure?.code, "loader-identity", descriptor.profileId)
            // OPPOSITE RESULT on the discriminator.
            assert.doesNotMatch(result?.failure?.reason ?? "", IMPORT_STAGE, descriptor.profileId)
        }
    })
})

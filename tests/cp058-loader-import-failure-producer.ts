/**
 * CP-ctx-058 L8a — producer for the T8 import-seam arm. Run ONLY as a child under
 * `tests/cp058-loader-import-failure-overlay.mjs`; see that file for why the seam needs a child.
 *
 * Everything here runs against the REAL vendored assets and the REAL installed dependencies. No
 * asset tree is copied, no `dependencyRoot` is injected, nothing is corrupted. That is the point:
 * the whole trust order must SUCCEED — rule binding, loader root, version, loader digests, shipped
 * manifest, vocabulary digests — so that the only thing left to fail is the `await import` the
 * overlay intercepts. Any earlier failure appears in the output as its own distinct reason, which is
 * exactly what the parent test discriminates on.
 *
 * Emits one JSON document on stdout between markers, so a stray warning cannot corrupt the parse.
 */
import { readFileSync } from "node:fs"
import { createOrdinaryCounterRegistry, DEFAULT_PROFILE_REGISTRATIONS } from "../lib/accounting/registry.js"
import { LEGACY_BODY_COUNTER } from "../lib/accounting/legacy-body-counter.js"
import { KIMI_K3_BODY_COUNTER_DESCRIPTOR } from "../lib/accounting/kimi-k3-body-counter.js"
import {
    DEEPSEEK_V4_PRO_BODY_COUNTER_DESCRIPTOR,
    GEMMA_4_E4B_IT_BODY_COUNTER_DESCRIPTOR,
    GLM_5_3_BODY_COUNTER_DESCRIPTOR,
} from "../lib/accounting/hf-json-body-counter.js"
import { CLAUDE_UTOK_V5_OPUS_DESCRIPTOR } from "../lib/accounting/claude-utok-all-family.js"
import { O200K_BODY_COUNTER_DESCRIPTOR } from "../lib/accounting/o200k-body-counter.js"

const FIXTURES = new URL("./fixtures/cp058-phase-b/", import.meta.url)

/** A row and its OFFICIAL expected count, so "still counting" means "still counting CORRECTLY". */
function expectedRow(profileId: string, rowId: string): { text: string; count: number } {
    const corpus = JSON.parse(readFileSync(new URL("corpus.json", FIXTURES), "utf8")) as {
        cases: { id: string; text: string }[]
    }
    const expectation = JSON.parse(readFileSync(new URL(`${profileId}.json`, FIXTURES), "utf8")) as {
        expected: { id: string; count: number }[]
    }
    const row = corpus.cases.find((entry) => entry.id === rowId)
    const expected = expectation.expected.find((entry) => entry.id === rowId)
    if (!row || !expected) throw Error(`fixture premise: ${profileId} must carry row ${rowId}`)
    return { text: row.text, count: expected.count }
}

const warnings: { message: string; details: unknown }[] = []

async function main() {
    const registry = await createOrdinaryCounterRegistry({
        legacyCounter: LEGACY_BODY_COUNTER,
        logger: { warn: (message, details) => warnings.push({ message, details }) },
        // The DEFAULT registrations — the production loaders on the production asset directory.
        profiles: DEFAULT_PROFILE_REGISTRATIONS,
    })

    const hf = [
        ["glm53Literal", GLM_5_3_BODY_COUNTER_DESCRIPTOR],
        ["deepseekV4ProLiteral", DEEPSEEK_V4_PRO_BODY_COUNTER_DESCRIPTOR],
        ["gemma4E4bItLiteral", GEMMA_4_E4B_IT_BODY_COUNTER_DESCRIPTOR],
    ] as const

    const failures: Record<string, { ready: boolean; code: string | null; reason: string | null; dependencyId: string | null }> = {}
    for (const [profileId, descriptor] of hf) {
        const result = await registry.prepareDescriptor(descriptor)
        failures[profileId] = {
            ready: result?.ready ?? false,
            code: result?.failure?.code ?? null,
            reason: result?.failure?.reason ?? null,
            dependencyId: result?.dependencyId ?? null,
        }
    }

    // The unrelated dependencies, MEASURED still counting correctly rather than merely "ready".
    const unaffected: Record<string, { ready: boolean; count: number | null; expected: number | null }> = {}
    const kimiRow = expectedRow("kimiK3Literal", "ascii-01")
    const kimi = await registry.prepareDescriptor(KIMI_K3_BODY_COUNTER_DESCRIPTOR)
    unaffected.kimiK3Literal = {
        ready: kimi?.ready ?? false,
        count: registry.resolveDescriptor(KIMI_K3_BODY_COUNTER_DESCRIPTOR)?.count(kimiRow.text) ?? null,
        expected: kimiRow.count,
    }
    for (const [name, descriptor] of [
        ["o200kBaseLiteral", O200K_BODY_COUNTER_DESCRIPTOR],
        ["claudeUtokV5Opus", CLAUDE_UTOK_V5_OPUS_DESCRIPTOR],
    ] as const) {
        const prepared = await registry.prepareDescriptor(descriptor)
        unaffected[name] = { ready: prepared?.ready ?? false, count: null, expected: null }
    }

    process.stdout.write(
        "<<<CP058_T8_IMPORT_JSON>>>" +
            JSON.stringify({
                failures,
                unaffected,
                warningProfileIds: warnings
                    .map((warning) => (warning.details as { profileIds?: string[] })?.profileIds?.[0] ?? null)
                    .filter((value): value is string => typeof value === "string")
                    .sort(),
            }) +
            "<<<END>>>\n",
    )
}

main().catch((cause) => {
    process.stderr.write(`producer failed: ${String((cause as Error)?.stack ?? cause)}\n`)
    process.exitCode = 1
})

/**
 * CP-ctx-058 Phase B — emit the inventory entries and shipped manifests for the compact-core models.
 *
 * WHY A GENERATOR RATHER THAN HAND-WRITTEN JSON. The vocabulary `assetId` is minted from a digest
 * over the whole count-determining closure, and both readers RECOMPUTE it rather than trust it. A
 * hand-transcribed digest is therefore not a shortcut that might be wrong — it is a value that must
 * be derived by exactly the code that checks it, or the entry simply will not parse. This script
 * imports `vocabularyClosureDigest` from the product source for that reason: agreement by
 * construction, not by careful copying.
 *
 * B-L2 TURNED THE GEMMA BLOCK INTO A LOOP. With one model, a literal block and a loop are the same
 * thing; with two, a literal block is two copies of the closure-minting rule that can drift apart
 * while both still emit parseable JSON. The per-model differences are exactly the rows of `MODELS`.
 *
 * ⚠ RUN IT IN TWO PHASES, AND RUN BOTH AFTER TOUCHING ANY PINNED FILE:
 *
 *     npx tsx tools/bpec-pack/emit-inventory-entries.ts <candidate repository commit>
 *     npx tsx tools/bpec-pack/emit-inventory-entries.ts --manifests-only
 *
 * A LICENCE FILE IS A CONTENT-ADDRESSED PRODUCT ARTIFACT, NOT PROSE. `NOTICES.md` and every
 * `*-MIT.txt` are byte-pinned in the inventory AND recorded in each shipped manifest that cites them,
 * so editing one is a BUILD STEP: skip the re-run and the copier refuses with a stale-pin error whose
 * message points at the manifest rather than at the edit. B-L2 learned this twice — once as
 * `assets disagree about license "NOTICES.md"` and once as nine failing tests after a one-line
 * wording fix.
 *
 * RECOVERING A BROKEN INVENTORY NEEDS GIT, because this script cannot repair what it cannot load:
 * it imports `qualified-inventory.js`, whose module-scope IIFE validates on import, so a
 * half-written inventory locks the tool out of its own fix. The escape is
 * `git checkout -- lib/accounting/qualified-inventory.json`, then both phases from that baseline.
 */
import { createHash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
    expectedRuntimeManifest,
    expectedVocabularyManifest,
    QUALIFIED_INVENTORY,
    vocabularyClosureDigest,
} from "../../lib/accounting/qualified-inventory.js"

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const ASSETS = path.join(PKG, "lib", "accounting", "assets")
const LICENSES = path.join(PKG, "lib", "accounting", "licenses")
const INVENTORY = path.join(PKG, "lib", "accounting", "qualified-inventory.json")

const pin = (root: string, file: string) => {
    const bytes = readFileSync(path.join(root, file))
    return { file, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }
}

/**
 * PHASE 2 — rewrite EVERY shipped manifest from the product's own derivation.
 *
 * MUST RUN IN A FRESH PROCESS, after phase 1 has written the inventory. `QUALIFIED_INVENTORY` is a
 * module-scope snapshot taken at import, so a process that has just mutated the JSON still holds the
 * old one; deriving manifests in the same process would silently emit the previous inventory's shape.
 *
 * WHY DERIVE RATHER THAN HAND-BUILD, which is what B-L1 did and B-L2 replaced. The copier's check is
 * `shipped manifest == inventory derivation`, so a generator that assembles its own manifest object is
 * a SECOND EXPRESSION of that derivation and can drift from it while both look right. B-L2 met this as
 * three test failures reading `Runtime asset manifest does not match the qualified CP-ctx-053
 * identity`: rewriting the shared `NOTICES.md` changed a licence pin recorded in the Claude assets'
 * manifests, which no generator owned. Driving `expectedRuntimeManifest` / `expectedVocabularyManifest`
 * makes agreement structural, and extends it to assets this tool does not otherwise touch.
 *
 * Package assets are skipped because they ship no manifest — their own `package.json` is their
 * manifest and is verified by digest, which is why `expectedRuntimeManifest` throws for one.
 */
if (process.argv.includes("--manifests-only")) {
    const written: string[] = []
    for (const asset of QUALIFIED_INVENTORY.assets) {
        if (asset.kind === "package") continue
        const derived =
            asset.kind === "vocabulary"
                ? expectedVocabularyManifest(asset.assetId)
                : expectedRuntimeManifest(asset.assetId)
        writeFileSync(path.join(ASSETS, asset.manifestFile), `${JSON.stringify(derived, null, 4)}\n`)
        written.push(asset.manifestFile)
    }
    console.log(JSON.stringify({ phase: "manifests-only", written }, null, 2))
    process.exit(0)
}

// --- the shared engine ---------------------------------------------------------------------
const enginePin = pin(ASSETS, "bpec_wasm.wasm")
const ENGINE_ID = `wasm-sha256:${enginePin.sha256}`
const ENGINE_MANIFEST = "bpec-wasm.json"

// B-L2's regex layer is compiled INTO this artifact, so its crates' licences travel with the engine
// rather than with any one model. `Unicode-License.txt` joins for `regex-syntax`'s General_Category
// and Perl class tables. See `NOTICES.md` §2 for the crate pins and the elections.
const engineLicenses = [
    pin(LICENSES, "NOTICES.md"),
    pin(LICENSES, "fancy-regex-MIT.txt"),
    pin(LICENSES, "rust-regex-MIT.txt"),
    pin(LICENSES, "aho-corasick-memchr-MIT.txt"),
    pin(LICENSES, "bit-set-bit-vec-MIT.txt"),
    pin(LICENSES, "Unicode-License.txt"),
]

const engineAsset = {
    assetId: ENGINE_ID,
    kind: "wasm",
    file: enginePin.file,
    bytes: enginePin.bytes,
    sha256: enginePin.sha256,
    manifestFile: ENGINE_MANIFEST,
    manifestSchemaVersion: "cp-ctx-058:ordinary-body-runtime-v2",
    imports: [],
    // The compact core's ABI. `init_adopt` and `rule_mask` are REQUIRED, not conformance-only: the
    // first is how a table is bound at all, and the second is the rule binding that stops an engine
    // from counting a vocabulary whose rule it does not implement.
    //
    // B-L2 RENAMED `rule_id` TO `rule_mask`. One artifact now implements a SET of rules with each
    // table's header naming the member it needs, so a scalar "the rule this artifact implements"
    // became false. The loader gates on this value FIRST, before any table is bound, which is why it
    // stays a pre-bind query rather than reporting the bound table's rule.
    requiredExports: [
        { name: "memory", kind: "memory" },
        { name: "alloc", kind: "function" },
        { name: "dealloc", kind: "function" },
        { name: "count", kind: "function" },
        { name: "init_adopt", kind: "function" },
        { name: "rule_mask", kind: "function" },
    ],
    conformanceOnlyExports: [{ name: "table_bytes", kind: "function" }],
    provenance: {
        candidateId: "bpec-wasm-compact-core",
        candidateRepositoryCommit: process.argv[2] ?? "UNSET",
        candidateManifestSha256: createHash("sha256")
            .update(readFileSync(path.join(PKG, "tools", "bpec-wasm", "src", "lib.rs")))
            .digest("hex"),
        sourcePath: "tools/bpec-wasm",
        evidenceRef: "testing/model-tokenizers/cp-ctx-058/results/compact-core-b-l4-node-24-windows.json",
    },
    licenses: engineLicenses,
}

// --- the models -----------------------------------------------------------------------------
// Every per-model difference lives here. Adding a model at B-L3/B-L4 is a row plus a packed table —
// not a second engine, and not a second copy of the closure rule.
const MODELS = [
    {
        dir: "gemma-4-e4b-it",
        profileId: "gemma4E4bItCompact",
        ruleId: "hf-bpe-spm-r1",
        algorithmRevision: "gemma-4-e4b-it-bpec-hf-bpe-spm-r1",
        repository: "google/gemma-4-E4B-it",
        revision: "ee0ef6023621cff504d758262d4e04895a5af4a2",
        evidenceRef: "tests/fixtures/cp058-phase-b/gemma4E4bItLiteral.json",
        licenseFiles: ["NOTICES.md", "Apache-2.0.txt"],
    },
    {
        dir: "deepseek-v4-pro",
        profileId: "deepseekV4ProCompact",
        ruleId: "hf-bpe-bytelevel-r1",
        algorithmRevision: "deepseek-v4-pro-bpec-hf-bpe-bytelevel-r1",
        repository: "deepseek-ai/DeepSeek-V4-Pro",
        revision: "b5968e9190ef611bbf34a7229255be88a0e937c1",
        evidenceRef: "tests/fixtures/cp058-phase-b/deepseekV4ProLiteral.json",
        licenseFiles: ["NOTICES.md", "deepseek-v4-pro-MIT.txt"],
    },
    {
        dir: "glm-5-3",
        profileId: "glm53Compact",
        ruleId: "hf-bpe-bytelevel-r1",
        algorithmRevision: "glm-5-3-bpec-hf-bpe-bytelevel-r1",
        repository: "zai-org/GLM-5.3",
        revision: "aca966e4e02791568aa6a4ced368624b3d897f42",
        evidenceRef: "tests/fixtures/cp058-phase-b/glm53Literal.json",
        licenseFiles: ["NOTICES.md", "glm-5-3-License.txt"],
    },
    {
        dir: "kimi-k3",
        profileId: "kimiK3Compact",
        ruleId: "tiktoken-r1",
        algorithmRevision: "kimi-k3-bpec-tiktoken-r1",
        repository: "moonshotai/Kimi-K3",
        revision: "f831ab66814297da540d832a5235f8e904f29d06",
        evidenceRef: "tests/fixtures/cp058-phase-b/kimiK3Literal.json",
        licenseFiles: ["NOTICES.md", "kimi-k3-License.txt"],
    },
] as const

const vocabularyAssets = []
const vocabularyProfiles = []
const summary = []

for (const model of MODELS) {
    const tablePin = pin(ASSETS, `${model.dir}/${model.dir}.bpec.zst`)
    const closureSha256 = vocabularyClosureDigest({
        ruleId: model.ruleId,
        file: tablePin.file,
        bytes: tablePin.bytes,
        sha256: tablePin.sha256,
        dataFiles: [],
        loaderAssetId: ENGINE_ID,
    })
    const asset = {
        assetId: `vocabulary-sha256:${closureSha256}`,
        kind: "vocabulary",
        ruleId: model.ruleId,
        file: tablePin.file,
        bytes: tablePin.bytes,
        sha256: tablePin.sha256,
        // Empty on purpose: each rule's whole vocabulary is its one packed table.
        // `tokenizer_config.json` is NOT a data file here — the compact core never reads it, and
        // pinning bytes the rule does not load would put something in the identity closure that
        // cannot change the count.
        dataFiles: [],
        loaderAssetId: ENGINE_ID,
        manifestFile: `${model.dir}/selected-profile.json`,
        manifestSchemaVersion: "cp-ctx-058:vocabulary-manifest-v1",
        closureSha256,
        source: {
            repository: model.repository,
            revision: model.revision,
            evidenceRef: model.evidenceRef,
        },
        licenses: model.licenseFiles.map((f) => pin(LICENSES, f)),
    }
    const profile = {
        profileId: model.profileId,
        algorithmRevision: model.algorithmRevision,
        assetId: asset.assetId,
        evidenceRef: "testing/model-tokenizers/cp-ctx-058/results/compact-core-b-l4-node-24-windows.json",
    }
    vocabularyAssets.push(asset)
    vocabularyProfiles.push(profile)
    summary.push({
        profileId: model.profileId,
        ruleId: model.ruleId,
        assetId: asset.assetId,
        closureSha256,
        tableBytes: tablePin.bytes,
    })
    // Manifests are NOT written here — see the `--manifests-only` phase above. Writing one from a
    // locally assembled object would be a second expression of the copier's `shipped == derived`
    // rule, which is the drift B-L2 met as three failing tests.
}

// --- write ------------------------------------------------------------------------------------
const inventory = JSON.parse(readFileSync(INVENTORY, "utf8"))
inventory.assets = [
    ...inventory.assets.filter(
        (a: { assetId: string; kind: string; provenance?: { candidateId?: string } }) =>
            !(a.kind === "vocabulary") &&
            a.assetId !== ENGINE_ID &&
            a.provenance?.candidateId !== "bpec-wasm-compact-core",
    ),
    engineAsset,
    ...vocabularyAssets,
]
const replacedProfileIds = new Set(vocabularyProfiles.map((p) => p.profileId))
inventory.profiles = [
    ...inventory.profiles.filter((p: { profileId: string }) => !replacedProfileIds.has(p.profileId)),
    ...vocabularyProfiles,
]

/**
 * RE-PIN EVERY ASSET'S LICENCE ENTRIES FROM DISK — including assets this generator does not own.
 *
 * ADDED AT B-L2 BECAUSE THE INVENTORY REFUSED TO PARSE, and the refusal was right. A licence pin is a
 * property of the FILE, not of the asset that cites it, and the inventory enforces that with a
 * cross-asset rule: every reference to one filename must carry the same bytes and digest. B-L2
 * rewrote the shared `NOTICES.md` (from 1,423 to 5,804 bytes) to cover the new engine crates and the
 * vocabulary assets. The generator re-pinned it for the three assets it emits and left the two Claude
 * `wasm` assets carrying the old pin, so the two halves disagreed and `parseQualifiedInventory` threw
 * at module scope: `assets disagree about license "NOTICES.md"`.
 *
 * Hand-editing the other assets' pins would have been exactly the transcription this generator exists
 * to remove. Re-deriving all of them here makes the generator the single home for licence pins, so a
 * future licence-text change is one run rather than a hunt for every referencing asset.
 */
for (const asset of inventory.assets as { licenses?: { file: string }[] }[]) {
    if (!Array.isArray(asset.licenses)) continue
    asset.licenses = asset.licenses.map((existing) => pin(LICENSES, existing.file))
}

writeFileSync(INVENTORY, `${JSON.stringify(inventory, null, 4)}\n`)

// The engine's manifest is likewise NOT written here; the `--manifests-only` phase derives it, and a
// second run of this script with that flag is the required second step.
console.log(
    JSON.stringify(
        {
            phase: "inventory",
            engineAssetId: ENGINE_ID,
            engineBytes: enginePin.bytes,
            models: summary,
            next: "re-run with --manifests-only, in a FRESH process, to derive every shipped manifest",
        },
        null,
        2,
    ),
)

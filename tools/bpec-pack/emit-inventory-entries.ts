/**
 * CP-ctx-058 Phase B — emit the inventory entries and shipped manifests for a compact-core model.
 *
 * WHY A GENERATOR RATHER THAN HAND-WRITTEN JSON. The vocabulary `assetId` is minted from a digest
 * over the whole count-determining closure, and both readers RECOMPUTE it rather than trust it. A
 * hand-transcribed digest is therefore not a shortcut that might be wrong — it is a value that must
 * be derived by exactly the code that checks it, or the entry simply will not parse. This script
 * imports `vocabularyClosureDigest` from the product source for that reason: agreement by
 * construction, not by careful copying.
 *
 * Run: npx tsx tools/bpec-pack/emit-inventory-entries.ts
 */
import { createHash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { vocabularyClosureDigest } from "../../lib/accounting/qualified-inventory.js"

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const ASSETS = path.join(PKG, "lib", "accounting", "assets")
const LICENSES = path.join(PKG, "lib", "accounting", "licenses")
const INVENTORY = path.join(PKG, "lib", "accounting", "qualified-inventory.json")

const pin = (root: string, file: string) => {
    const bytes = readFileSync(path.join(root, file))
    return { file, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }
}

// --- the shared engine ---------------------------------------------------------------------
const enginePin = pin(ASSETS, "bpec_wasm.wasm")
const ENGINE_ID = `wasm-sha256:${enginePin.sha256}`
const ENGINE_MANIFEST = "bpec-wasm.json"

const engineLicenses = [pin(LICENSES, "NOTICES.md")]

const engineAsset = {
    assetId: ENGINE_ID,
    kind: "wasm",
    file: enginePin.file,
    bytes: enginePin.bytes,
    sha256: enginePin.sha256,
    manifestFile: ENGINE_MANIFEST,
    manifestSchemaVersion: "cp-ctx-058:ordinary-body-runtime-v2",
    imports: [],
    // The compact core's ABI. `init_adopt` and `rule_id` are REQUIRED, not conformance-only: the
    // first is how a table is bound at all, and the second is the rule binding that stops an engine
    // implementing one rule from counting a vocabulary declared under another.
    requiredExports: [
        { name: "memory", kind: "memory" },
        { name: "alloc", kind: "function" },
        { name: "dealloc", kind: "function" },
        { name: "count", kind: "function" },
        { name: "init_adopt", kind: "function" },
        { name: "rule_id", kind: "function" },
    ],
    conformanceOnlyExports: [{ name: "table_bytes", kind: "function" }],
    provenance: {
        candidateId: "bpec-wasm-compact-core",
        candidateRepositoryCommit: process.argv[2] ?? "UNSET",
        candidateManifestSha256: createHash("sha256")
            .update(readFileSync(path.join(PKG, "tools", "bpec-wasm", "src", "lib.rs")))
            .digest("hex"),
        sourcePath: "tools/bpec-wasm",
        evidenceRef: "testing/model-tokenizers/cp-ctx-058/results/compact-core-node-24-windows.json",
    },
    licenses: engineLicenses,
}

// --- Gemma-4 ---------------------------------------------------------------------------------
const GEMMA_DIR = "gemma-4-e4b-it"
const tablePin = pin(ASSETS, `${GEMMA_DIR}/${GEMMA_DIR}.bpec.zst`)
const GEMMA_RULE = "hf-bpe-spm-r1"
const GEMMA_MANIFEST = `${GEMMA_DIR}/selected-profile.json`
const gemmaLicenses = [pin(LICENSES, "NOTICES.md"), pin(LICENSES, "Apache-2.0.txt")]

const closureSha256 = vocabularyClosureDigest({
    ruleId: GEMMA_RULE,
    file: tablePin.file,
    bytes: tablePin.bytes,
    sha256: tablePin.sha256,
    dataFiles: [],
    loaderAssetId: ENGINE_ID,
})

const gemmaAsset = {
    assetId: `vocabulary-sha256:${closureSha256}`,
    kind: "vocabulary",
    ruleId: GEMMA_RULE,
    file: tablePin.file,
    bytes: tablePin.bytes,
    sha256: tablePin.sha256,
    // Empty on purpose: this rule's whole vocabulary is the one packed table. `tokenizer_config.json`
    // is NOT a data file here — the compact core never reads it, and pinning bytes the rule does not
    // load would put something in the identity closure that cannot change the count.
    dataFiles: [],
    loaderAssetId: ENGINE_ID,
    manifestFile: GEMMA_MANIFEST,
    manifestSchemaVersion: "cp-ctx-058:vocabulary-manifest-v1",
    closureSha256,
    source: {
        repository: "google/gemma-4-E4B-it",
        revision: "ee0ef6023621cff504d758262d4e04895a5af4a2",
        evidenceRef: "tests/fixtures/cp058-phase-b/gemma4E4bItLiteral.json",
    },
    licenses: gemmaLicenses,
}

const gemmaProfile = {
    profileId: "gemma4E4bItCompact",
    algorithmRevision: "gemma-4-e4b-it-bpec-hf-bpe-spm-r1",
    assetId: gemmaAsset.assetId,
    evidenceRef: "testing/model-tokenizers/cp-ctx-058/results/compact-core-node-24-windows.json",
}

// --- write ------------------------------------------------------------------------------------
const inventory = JSON.parse(readFileSync(INVENTORY, "utf8"))
inventory.assets = [
    ...inventory.assets.filter(
        (a: { assetId: string; kind: string }) =>
            !(a.kind === "vocabulary") && a.assetId !== ENGINE_ID && a.provenance?.candidateId !== "bpec-wasm-compact-core",
    ),
    engineAsset,
    gemmaAsset,
]
inventory.profiles = [
    ...inventory.profiles.filter((p: { profileId: string }) => p.profileId !== gemmaProfile.profileId),
    gemmaProfile,
]
writeFileSync(INVENTORY, `${JSON.stringify(inventory, null, 4)}\n`)

const engineManifest = {
    schemaVersion: engineAsset.manifestSchemaVersion,
    asset: {
        assetId: engineAsset.assetId,
        kind: engineAsset.kind,
        artifact: engineAsset.file,
        bytes: engineAsset.bytes,
        sha256: engineAsset.sha256,
        imports: engineAsset.imports,
        requiredExports: engineAsset.requiredExports,
        conformanceOnlyExports: engineAsset.conformanceOnlyExports,
    },
    profiles: [],
    provenance: engineAsset.provenance,
    licenses: engineAsset.licenses,
}
writeFileSync(path.join(ASSETS, ENGINE_MANIFEST), `${JSON.stringify(engineManifest, null, 4)}\n`)

const gemmaManifest = {
    schemaVersion: gemmaAsset.manifestSchemaVersion,
    asset: {
        assetId: gemmaAsset.assetId,
        kind: gemmaAsset.kind,
        ruleId: gemmaAsset.ruleId,
        vocabulary: gemmaAsset.file,
        bytes: gemmaAsset.bytes,
        sha256: gemmaAsset.sha256,
        dataFiles: gemmaAsset.dataFiles,
        loaderAssetId: gemmaAsset.loaderAssetId,
        closureSha256: gemmaAsset.closureSha256,
    },
    profiles: [{ profileId: gemmaProfile.profileId, algorithmRevision: gemmaProfile.algorithmRevision }],
    source: gemmaAsset.source,
    licenses: gemmaAsset.licenses,
}
writeFileSync(path.join(ASSETS, GEMMA_MANIFEST), `${JSON.stringify(gemmaManifest, null, 4)}\n`)

console.log(
    JSON.stringify(
        {
            engineAssetId: ENGINE_ID,
            engineBytes: enginePin.bytes,
            gemmaAssetId: gemmaAsset.assetId,
            closureSha256,
            tableBytes: tablePin.bytes,
            profileId: gemmaProfile.profileId,
        },
        null,
        2,
    ),
)

import { readFileSync } from "node:fs"
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
    canonicalJson,
    expectedRuntimeManifest,
    parseQualifiedInventory,
    qualifiedPackageAsset,
    qualifiedPackageProfile,
    qualifiedProfile,
    qualifiedProfilesForAsset,
    qualifiedWasmAsset,
    qualifiedWasmProfile,
    QUALIFIED_INVENTORY,
    QUALIFIED_INVENTORY_SCHEMA_VERSION,
    QualifiedInventoryError,
} from "../lib/accounting/qualified-inventory.js"
import {
    SELECTED_CTOK_V5_OPUS_ARTIFACT,
    SELECTED_CTOK_V5_OPUS_DESCRIPTOR,
    SELECTED_CTOK_V5_OPUS_LICENSES,
} from "../lib/accounting/selected-ctok-v5-opus.js"

const ACCOUNTING = new URL("../lib/accounting/", import.meta.url)
const INVENTORY_URL = new URL("qualified-inventory.json", ACCOUNTING)
const INVENTORY_TEXT = readFileSync(INVENTORY_URL, "utf8")
const LOADER_SOURCE = readFileSync(new URL("selected-ctok-v5-opus.ts", ACCOUNTING), "utf8")
const COPIER_SOURCE = readFileSync(
    new URL("../scripts/copy-runtime-assets.mjs", import.meta.url),
    "utf8",
)
const HEX64 = /[0-9a-f]{64}/

/** Parse the real inventory, apply one mutation, and hand it back to the same parser. */
function mutated(apply: (inventory: any) => void): string {
    const draft = JSON.parse(INVENTORY_TEXT)
    apply(draft)
    return JSON.stringify(draft)
}

describe("CP-ctx-058 INV — the checked-in qualified inventory", () => {
    it("parses and names exactly the asset and profile this package ships", () => {
        assert.equal(QUALIFIED_INVENTORY.schemaVersion, QUALIFIED_INVENTORY_SCHEMA_VERSION)
        // CP-ctx-058 A2/A3 — THREE assets and FOUR profiles. The population is asserted
        // deliberately rather than derived: it is the one place a silently added or dropped asset
        // becomes a review decision.
        //
        // Phase A contributes all three: the all-family artifact current Claude counting uses, the
        // retired `v5-only` artifact retained purely so a pre-L2 persisted epoch still resolves, and
        // A3's `gpt-tokenizer` PACKAGE dependency, which ships no bytes of its own. The four
        // profiles are the two all-family facades (Opus, Sonnet), the retained `selectedCtokV5Opus`
        // binding, and `o200kBaseLiteral`.
        //
        // ⚠ FELL FROM NINE AND EIGHT AT L9-U. L8a added six assets — TWO loader packages
        // (`tiktoken`, `@huggingface/tokenizers`) live only through a vocabulary edge, and FOUR
        // vendored vocabularies (Kimi K3, GLM-5.3, DeepSeek V4 Pro, Gemma-4 E4B) — with four
        // profiles counting through them. The user's 2026-09-18 ruling withdrew that runtime form
        // on resident memory, not on any fault in the counting rules it implemented: the offline
        // conformance those profiles passed is retained as the compact WASM core's acceptance
        // oracle. This assertion is what makes their return a review decision rather than a diff.
        //
        // ⚠ ROSE TO FIVE AND FIVE AT B-L1, and this is the first instalment of that return — ONE
        // model, not four. Two assets: the shared `bpec_wasm.wasm` engine (live only through a
        // vocabulary edge, exactly as the withdrawn loader packages were) and Gemma-4's packed
        // table. One profile, `gemma4E4bItCompact`, counting through the table.
        //
        // The shape differs from the withdrawn form in the way the ruling asked for: the engine is
        // 22,357 bytes and serves every future Phase-B model, and the table is a 4.1 MB compiled
        // artifact rather than a 32 MB vendored `tokenizer.json` parsed at runtime. Measured cost is
        // 19.81 MiB of linear memory against the withdrawn form's 130–410 MiB resident per model.
        // B-L2..B-L4 add one asset and one profile each; the engine count does not move again.
        //
        // ⚠ ROSE TO SIX AND SIX AT B-L2, and the prediction on the line above is what it confirms:
        // DeepSeek V4 Pro added exactly ONE asset (its packed table) and ONE profile
        // (`deepseekV4ProCompact`), with NO second engine — rule 2 `hf-bpe-bytelevel` landed inside
        // the same `bpec_wasm.wasm`, because the rule travels in each table's header rather than in
        // the artifact. That is the architectural claim made observable: a second vocabulary on one
        // engine, sharing one compiled module and binding its own instance.
        //
        // The engine's own bytes DID move (22,357 → 862,521) since rule 2's split chain compiles in a
        // regex engine, and its `assetId` is a digest over those bytes — which re-mints Gemma's
        // `assetId` too, because a vocabulary's closure includes its `loaderAssetId`. That is the
        // identity rule working as designed, not churn: a re-pack or rule revision re-mints
        // automatically rather than needing anyone to notice.
        //
        // ⚠ ROSE TO SEVEN AND SEVEN AT B-L3, confirming the same prediction a second time: GLM-5.3
        // added exactly ONE asset and ONE profile (`glm53Compact`), with no second engine — and this
        // time the model needed a FEATURE the engine did not have. `ignore_merges` arrived as a flag
        // bit and an APPENDED table section, so Gemma's and DeepSeek's packed tables are byte-
        // identical under the extended layout and still bind: no re-pack, no format version bump.
        //
        // The engine's bytes moved again (862,191 → 910,013): +972 for the whole-pre-token lookup and
        // +46,850 for the `unicode-case` tables GLM's `(?i:…)` pattern needs, which were established
        // by a one-variable experiment rather than inherited. So all THREE vocabularies re-mint here,
        // which is the same identity rule doing the same work — now over three dependents.
        // ROSE TO EIGHT AND EIGHT AT B-L4, confirming the same prediction a THIRD time and under the
        // hardest case for it: Kimi K3 added exactly ONE asset and ONE profile (`kimiK3Compact`) with
        // no second engine, even though it is the first vocabulary whose rule is NOT HuggingFace BPE.
        // tiktoken keys ranks by byte string rather than by id pair, so rule 3 brought its own merge,
        // its own table section and the pinned wrapper's chunking constants - and still cost one asset
        // and one profile. That the per-model cost survived a change of rule FAMILY is what makes it a
        // property of the architecture rather than of the rules resembling each other.
        //
        // The engine's bytes moved again (910,013 -> 934,801): +21,952 for the `unicode-script` tables
        // Kimi's `\p{Han}` needs, established by a one-variable experiment as `unicode-case` was, and
        // +2,836 for rule 3's own code. So all FOUR vocabularies re-mint here - the identity rule
        // doing the same work over four dependents.
        assert.equal(QUALIFIED_INVENTORY.assets.length, 8)
        assert.equal(QUALIFIED_INVENTORY.profiles.length, 8)

        const opus = qualifiedWasmProfile("claudeUtokV5Opus")
        const sonnet = qualifiedWasmProfile("claudeUtokV5Sonnet")
        const allFamily = qualifiedWasmAsset(opus.assetId)
        assert.equal(opus.family, 2)
        assert.equal(sonnet.family, 3)
        assert.equal(allFamily.file, "claude_utok_wasm_all_family.wasm")
        assert.equal(allFamily.bytes, 628_342)
        assert.equal(allFamily.manifestFile, "claude-utok-all-family.json")
        assert.equal(allFamily.requiredExports.length, 4)
        assert.equal(allFamily.licenses.length, 6)

        // THE FACADE SET ONE PREPARATION MAKES USABLE. Two profiles keyed to one `assetId` is what
        // makes A2's second facade cost no second dependency — structurally, not by convention.
        assert.deepEqual(
            qualifiedProfilesForAsset(allFamily.assetId).map((entry) => entry.profileId),
            ["claudeUtokV5Opus", "claudeUtokV5Sonnet"],
        )

        const retained = qualifiedWasmProfile("selectedCtokV5Opus")
        const retainedAsset = qualifiedWasmAsset(retained.assetId)
        assert.equal(retained.algorithmRevision, "utok-wasm-v5-only-v1")
        assert.equal(retainedAsset.file, "claude_utok_wasm_v5.wasm")
        assert.equal(retainedAsset.bytes, 543_926)
        assert.notEqual(retainedAsset.assetId, allFamily.assetId)
        // Its own dependency, so its failure cannot disable the artifact current counting uses.
        assert.deepEqual(
            qualifiedProfilesForAsset(retainedAsset.assetId).map((entry) => entry.profileId),
            ["selectedCtokV5Opus"],
        )
    })

    it("keeps the descriptor and artifact its ~20 consumers already depend on", () => {
        assert.deepEqual(SELECTED_CTOK_V5_OPUS_DESCRIPTOR, {
            profileId: "selectedCtokV5Opus",
            algorithmRevision: "utok-wasm-v5-only-v1",
            assetId: "wasm-sha256:72804be70583b5951885fc7e0b70722974051ecb95550dd2eccde14b5ce8937a",
        })
        assert.deepEqual(SELECTED_CTOK_V5_OPUS_ARTIFACT, {
            file: "claude_utok_wasm_v5.wasm",
            bytes: 543_926,
            sha256: "72804be70583b5951885fc7e0b70722974051ecb95550dd2eccde14b5ce8937a",
            family: 2,
        })
        assert.equal(SELECTED_CTOK_V5_OPUS_LICENSES.length, 6)
    })

    it("drives the shipped runtime manifest, and that comparison can fail", () => {
        const shipped = JSON.parse(
            readFileSync(new URL("assets/selected-ctok-v5-opus.json", ACCOUNTING), "utf8"),
        )
        const derived = expectedRuntimeManifest(SELECTED_CTOK_V5_OPUS_DESCRIPTOR.assetId)
        assert.equal(canonicalJson(shipped), canonicalJson(derived))

        // CONFUSABLE NEGATIVE through the same comparison. Without it, two sides that degraded
        // together — an empty derived manifest against an empty shipped one — would read as
        // agreement; this proves the comparison discriminates a single changed field.
        const tampered = JSON.parse(JSON.stringify(shipped))
        tampered.provenance.sourcePath = "different/source"
        assert.notEqual(canonicalJson(tampered), canonicalJson(derived))
    })

    it("re-parses its own bytes, so the rejections below are not a parser that refuses everything", () => {
        const reparsed = parseQualifiedInventory(INVENTORY_TEXT)
        assert.equal(reparsed.profiles[0]!.profileId, "claudeUtokV5Opus")
        // An INDEPENDENT pin, not the parsed value compared against itself — a self-referential
        // control would pass against any bytes the parser happened to accept.
        assert.equal(
            reparsed.assets[0]!.sha256,
            "7b55ece284358392ddae7a20457dd1a4acc77425921a625e0d09aaa7e6a10f33",
        )
    })

    it("refuses a foreign schema version", () => {
        assert.throws(
            () => parseQualifiedInventory(mutated((i) => (i.schemaVersion = "cp-ctx-058:other"))),
            QualifiedInventoryError,
        )
    })

    it("refuses a dependency id that does not encode its own artifact digest", () => {
        // The minting rule (EP-D-ii) made mechanical: a changed asset MUST mint a new id, so an id
        // that names one artifact while pinning another is unwritable rather than discouraged.
        assert.throws(
            () =>
                parseQualifiedInventory(
                    mutated((i) => {
                        i.assets[0].sha256 = "a".repeat(64)
                    }),
                ),
            /assetId must be/,
        )
    })

    it("refuses an empty license closure", () => {
        assert.throws(
            () => parseQualifiedInventory(mutated((i) => (i.assets[0].licenses = []))),
            /licenses must not be empty/,
        )
    })

    it("refuses a profile that names no registered asset", () => {
        assert.throws(
            () =>
                parseQualifiedInventory(
                    mutated((i) => (i.profiles[0].assetId = "wasm-sha256:" + "b".repeat(64))),
                ),
            /names no registered asset/,
        )
    })

    it("refuses a repeated profile id and a non-integer family", () => {
        assert.throws(
            () =>
                parseQualifiedInventory(
                    mutated((i) => i.profiles.push(JSON.parse(JSON.stringify(i.profiles[0])))),
                ),
            /profiles repeat/,
        )
        assert.throws(
            () => parseQualifiedInventory(mutated((i) => (i.profiles[0].family = 2.5))),
            /family must be a non-negative safe integer/,
        )
    })

    it("is the single home: neither former home still hard-codes a digest", () => {
        // INSTRUMENT CONTROL FIRST. A "no hex64 here" assertion proves nothing unless the pattern
        // can fire at all, so name the intended witness before reading the negatives.
        assert.match(INVENTORY_TEXT, HEX64, "the inventory must carry the digests it now homes")

        assert.doesNotMatch(LOADER_SOURCE, HEX64)
        assert.doesNotMatch(COPIER_SOURCE, HEX64)
        // ...and both reach that single home rather than having simply dropped the closure.
        assert.match(LOADER_SOURCE, /qualified-inventory\.js/)
        assert.match(COPIER_SOURCE, /qualified-inventory\.json/)
    })
})

describe("CP-ctx-058 L3 — the PACKAGE-MODULE asset kind", () => {
    /** Index of the one package asset, found rather than assumed, so a reorder cannot mislead. */
    const PACKAGE_INDEX = QUALIFIED_INVENTORY.assets.findIndex((asset) => asset.kind === "package")
    const WASM_INDEX = QUALIFIED_INVENTORY.assets.findIndex((asset) => asset.kind === "wasm")
    const PACKAGE_PROFILE_INDEX = QUALIFIED_INVENTORY.profiles.findIndex(
        (profile) => profile.kind === "package",
    )

    it("PREMISE: the inventory really carries one package asset and its profile", () => {
        assert.ok(PACKAGE_INDEX >= 0 && WASM_INDEX >= 0 && PACKAGE_PROFILE_INDEX >= 0)
    })

    it("describes a dependency this package DOES NOT ship, with no invented WASM fields", () => {
        const asset = qualifiedPackageAsset(
            QUALIFIED_INVENTORY.assets[PACKAGE_INDEX]!.assetId,
        )
        assert.equal(asset.packageName, "gpt-tokenizer")
        assert.equal(asset.packageVersion, "3.4.0")
        assert.equal(asset.entry, "gpt-tokenizer/encoding/o200k_base")
        assert.equal(asset.license.spdxId, "MIT")
        assert.match(asset.provenance.integrity, /^sha512-/)
        // THE MINTING RULE, on a package: the id encodes the VOCABULARY digest, so a changed
        // vocabulary mints a new dependency id exactly as changed artifact bytes do for WebAssembly.
        assert.equal(asset.assetId, `package-sha256:${asset.sha256}`)
        // The licence names a pinned file rather than repeating its digest — one home, not two.
        assert.ok(asset.pinnedFiles.some((pin) => pin.file === asset.license.file))
        // ...and the vocabulary is deliberately NOT among them: it is verified once against the
        // installed tree by the o200k suite, and proved functionally by the 57 reference plans.
        assert.ok(!asset.pinnedFiles.some((pin) => pin.file === asset.file))
        // No WASM field borrowed. `in` rather than a value check, so an explicit `undefined` fails too.
        // `licenses` LEFT THIS LIST DELIBERATELY at L8a: a package whose published tarball ships no
        // licence file (measured for `tiktoken@1.0.22`) must pin the copy ICM ships, so the field is
        // legal on all three kinds and is no longer foreign to a package.
        for (const field of ["manifestFile", "requiredExports", "imports"]) {
            assert.equal(field in asset, false, `package asset must not carry ${field}`)
        }
    })

    it("derives a profile's kind FROM ITS ASSET, so the two cannot disagree", () => {
        const profile = qualifiedPackageProfile("o200kBaseLiteral")
        assert.equal(profile.kind, "package")
        assert.equal("family" in profile, false)
        assert.equal(qualifiedWasmProfile("claudeUtokV5Opus").kind, "wasm")
        // The narrowing accessors are the invariant: asking for the wrong kind throws rather than
        // handing WASM machinery a profile with no family.
        assert.throws(() => qualifiedWasmProfile("o200kBaseLiteral"), /has no WebAssembly family/)
        assert.throws(() => qualifiedPackageProfile("claudeUtokV5Opus"), /not a package dependency/)
        assert.throws(
            () => qualifiedWasmAsset(QUALIFIED_INVENTORY.assets[PACKAGE_INDEX]!.assetId),
            /not a WebAssembly artifact/,
        )
        assert.throws(
            () => qualifiedPackageAsset(QUALIFIED_INVENTORY.assets[WASM_INDEX]!.assetId),
            /not a package dependency/,
        )
    })

    it("has no runtime manifest to derive, and says so rather than emitting an empty one", () => {
        // A package ships no manifest beside itself; its own `package.json` is its manifest and is
        // verified by digest. Deriving an "expected manifest" would describe a file that never exists.
        assert.throws(
            () => expectedRuntimeManifest(QUALIFIED_INVENTORY.assets[PACKAGE_INDEX]!.assetId),
            /not a WebAssembly artifact/,
        )
        // POSITIVE CONTROL through the same call, so the throw above is about the KIND and not about
        // `expectedRuntimeManifest` being broken.
        assert.ok(expectedRuntimeManifest(QUALIFIED_INVENTORY.assets[WASM_INDEX]!.assetId))
    })

    it("refuses a field borrowed from the other kind, in BOTH directions", () => {
        // A field with nothing to describe reads as a verified pin while pinning nothing — which is
        // exactly what "not invented WASM fields on a package" forbids.
        assert.throws(
            () =>
                parseQualifiedInventory(
                    mutated((i) => (i.assets[PACKAGE_INDEX].manifestFile = "invented.json")),
                ),
            /must not carry manifestFile/,
        )
        assert.throws(
            () =>
                parseQualifiedInventory(
                    mutated((i) => (i.assets[WASM_INDEX].packageName = "invented")),
                ),
            /must not carry packageName/,
        )
    })

    it("refuses a package profile carrying family, and a wasm profile missing it", () => {
        assert.throws(
            () =>
                parseQualifiedInventory(
                    mutated((i) => (i.profiles[PACKAGE_PROFILE_INDEX].family = 2)),
                ),
            /must not carry family/,
        )
        assert.throws(
            () => parseQualifiedInventory(mutated((i) => delete i.profiles[0].family)),
            /family must be a non-negative safe integer/,
        )
    })

    it("refuses a version RANGE, a malformed integrity, and an unknown kind", () => {
        for (const version of ["^3.4.0", "~3.4.0", "3.x", "latest"]) {
            assert.throws(
                () =>
                    parseQualifiedInventory(
                        mutated((i) => (i.assets[PACKAGE_INDEX].packageVersion = version)),
                    ),
                /must be an exact version/,
                version,
            )
        }
        assert.throws(
            () =>
                parseQualifiedInventory(
                    mutated(
                        (i) =>
                            (i.assets[PACKAGE_INDEX].provenance.integrity =
                                "27f8d3ae0c855d4cd365fb0ec662aa8dc3c585095c88fefed79377336326730e"),
                    ),
                ),
            /subresource-integrity/,
        )
        assert.throws(
            () =>
                parseQualifiedInventory(
                    mutated((i) => {
                        i.assets[PACKAGE_INDEX].kind = "tarball"
                        i.assets[PACKAGE_INDEX].assetId =
                            `tarball-sha256:${i.assets[PACKAGE_INDEX].sha256}`
                    }),
                ),
            /kind must be "wasm", "package" or "vocabulary"/,
        )
    })

    it("refuses a licence naming no pinned file, and a vocabulary repeated among the pins", () => {
        assert.throws(
            () =>
                parseQualifiedInventory(
                    mutated((i) => (i.assets[PACKAGE_INDEX].license.file = "NOTICE.absent")),
                ),
            /names no pinned file/,
        )
        assert.throws(
            () =>
                parseQualifiedInventory(
                    mutated((i) =>
                        i.assets[PACKAGE_INDEX].pinnedFiles.push({
                            file: i.assets[PACKAGE_INDEX].file,
                            bytes: i.assets[PACKAGE_INDEX].bytes,
                            sha256: i.assets[PACKAGE_INDEX].sha256,
                        }),
                    ),
                ),
            /must not repeat in pinnedFiles/,
        )
    })

    it("still enforces the minting rule on a package asset", () => {
        assert.throws(
            () =>
                parseQualifiedInventory(
                    mutated((i) => (i.assets[PACKAGE_INDEX].sha256 = "c".repeat(64))),
                ),
            /assetId must be/,
        )
    })
})
